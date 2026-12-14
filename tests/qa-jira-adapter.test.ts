import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JiraReadError, JiraRestAdapter, type JiraProviderConfig } from '../src/qa/jira/rest.js';
import type { JiraReadErrorCode } from '../src/qa/jira/rest.js';
import { jiraCommentPagesFixture, jiraIssueFixture } from './fixtures/qa-jira.js';

const token = 'test-api-token-do-not-leak';
const email = 'qa-reader@example.test';
const environment = { JIRA_EMAIL: email, QA_JIRA_TOKEN: token };
const provider: JiraProviderConfig = {
  id: 'jira',
  endpoint: 'https://jira.example.test',
  credential_env: 'QA_JIRA_TOKEN',
  acceptance_criteria_field_ids: ['customfield_10001'],
};

function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  return new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });
}

function issuePayload(): unknown {
  return structuredClone(jiraIssueFixture);
}

function makeAdapter(fetcher: typeof fetch, overrides: { timeout_ms?: number; max_response_bytes?: number } = {}) {
  return new JiraRestAdapter(provider, { fetcher, environment, ...overrides });
}

test('reads the exact configured Jira issue and preserves normalized ADF references and metadata', async () => {
  const requests: Array<{ url: URL; method: string; authorization: string | null; redirect: RequestRedirect | undefined }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    requests.push({ url, method: init?.method ?? '', authorization: headers.get('authorization'), redirect: init?.redirect });
    return jsonResponse(issuePayload());
  }) as typeof fetch;
  const issue = await makeAdapter(fetcher).getIssueResource('QA-42');

  assert.equal(issue.issue_key, 'QA-42');
  assert.equal(issue.issue_id, '10042');
  assert.equal(issue.summary, 'Complete a checkout');
  assert.match(issue.description?.text ?? '', /product guide/);
  assert.ok(issue.description?.references.some(reference => reference.target === 'https://docs.example.test/checkout'));
  assert.ok(issue.description?.references.some(reference => reference.kind === 'mention' && reference.target === 'account-17'));
  assert.equal(issue.issue_type?.name, 'Story');
  assert.equal(issue.status?.name, 'In Progress');
  assert.equal(issue.created_at, '2026-12-01T09:00:00.000+0200');
  assert.equal(issue.updated_at, '2026-12-02T11:30:00.000+0200');
  assert.equal(issue.parent?.issue_key, 'QA-10');
  assert.deepEqual(issue.subtasks.map(subtask => subtask.issue_key), ['QA-43']);
  assert.deepEqual(issue.issue_links.map(link => [link.link_type, link.outward?.issue_key]), [['blocks', 'QA-44']]);
  assert.equal(issue.acceptance_criteria_fields[0]?.field_id, 'customfield_10001');
  assert.match(issue.acceptance_criteria_fields[0]?.value?.text ?? '', /Invalid payment shows an error/);
  assert.equal(issue.source_ref.source_type, 'requirement');
  assert.match(issue.source_ref.revision, /^sha256:[a-f0-9]{64}$/);
  assert.equal(issue.source_ref.locator, 'https://jira.example.test/browse/QA-42');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url.origin, 'https://jira.example.test');
  assert.equal(requests[0]?.url.pathname, '/rest/api/3/issue/QA-42');
  const requestedFields = requests[0]?.url.searchParams.get('fields')?.split(',') ?? [];
  assert.ok(requestedFields.includes('customfield_10001'));
  assert.ok(!requestedFields.includes('customfield_10002'));
  assert.equal(requests[0]?.method, 'GET');
  assert.equal(requests[0]?.redirect, 'manual');
  assert.equal(requests[0]?.authorization, `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`);
});

test('maps exact issue keys into the shared JiraPort requirements without search or comments', async () => {
  const urls: URL[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(new URL(String(input)));
    assert.equal(init?.method, 'GET');
    return jsonResponse(issuePayload());
  }) as typeof fetch;
  const result = await makeAdapter(fetcher).getRequirements({
    project: { project_id: 'shop', environment_id: 'staging' },
    requirement_ids: ['QA-42'],
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.length, 1);
  assert.equal(result.value[0]?.requirement_id, 'QA-42');
  assert.equal(result.value[0]?.title, 'Complete a checkout');
  assert.deepEqual(result.value[0]?.acceptance_criteria, [
    'Valid payment displays confirmation.',
    '- Invalid payment shows an error.',
  ]);
  assert.equal(result.value[0]?.source_refs[0]?.source_id, 'jira:QA-42');
  assert.equal(urls.length, 1);
  assert.equal(urls[0]?.pathname, '/rest/api/3/issue/QA-42');
  assert.ok(urls.every(url => !url.pathname.includes('/search')));
});

test('reports missing requested fields and does not invent acceptance criteria', async () => {
  const payload = structuredClone(jiraIssueFixture) as unknown as { key: string; fields: Record<string, unknown> };
  delete payload.fields.customfield_10001;
  delete payload.fields.status;
  const fetcher = (async () => jsonResponse(payload)) as typeof fetch;
  const adapter = makeAdapter(fetcher);

  const issue = await adapter.getIssueResource('QA-42');
  assert.ok(issue.missing_fields.includes('customfield_10001'));
  assert.ok(issue.missing_fields.includes('status'));
  assert.equal(issue.acceptance_criteria_fields[0]?.value, null);
  const result = await adapter.getRequirements({ project: { project_id: 'shop', environment_id: 'staging' }, requirement_ids: ['QA-42'] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, 'not_found');
  assert.match(result.error.message, /acceptance-criteria fields/);
});

test('reads comments as a separate bounded paginated resource', async () => {
  const requests: URL[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url);
    assert.equal(init?.method, 'GET');
    assert.equal(url.pathname, '/rest/api/3/issue/QA-42/comment');
    return jsonResponse(url.searchParams.get('startAt') === '0' ? jiraCommentPagesFixture.first : jiraCommentPagesFixture.second);
  }) as typeof fetch;
  const adapter = makeAdapter(fetcher);

  const first = await adapter.getCommentsResource('QA-42', { page_size: 2 });
  assert.equal(first.start_at, 0);
  assert.equal(first.total, 3);
  assert.equal(first.comments[0]?.body?.text, 'Please verify the invalid card path.');
  assert.equal(first.comments[0]?.author?.display_name, 'QA Owner');
  assert.ok(first.next_cursor);
  const second = await adapter.getCommentsResource('QA-42', { page_size: 2, cursor: first.next_cursor });
  assert.equal(second.start_at, 2);
  assert.equal(second.comments[0]?.comment_id, '50003');
  assert.equal(second.next_cursor, undefined);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(url => url.origin === 'https://jira.example.test'));
  assert.deepEqual(requests.map(url => url.searchParams.get('startAt')), ['0', '2']);
});

test('rejects invalid keys, duplicate requirement keys, and invalid comment cursors before fetching', async () => {
  let calls = 0;
  const fetcher = (async () => { calls += 1; return jsonResponse(issuePayload()); }) as typeof fetch;
  const adapter = makeAdapter(fetcher);

  await assert.rejects(adapter.getIssueResource('../QA-42'), (error: unknown) => error instanceof JiraReadError && error.code === 'invalid_issue_key');
  await assert.rejects(adapter.getCommentsResource('QA-42', { cursor: 'not-a-valid-cursor!' }), (error: unknown) => error instanceof JiraReadError && error.code === 'invalid_cursor');
  const result = await adapter.getRequirements({ project: { project_id: 'shop', environment_id: 'staging' }, requirement_ids: ['QA-42', 'QA-42'] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'invalid_request');
  assert.equal(calls, 0);
});

test('rejects unconfigured or unsafe Jira endpoints before fetching', () => {
  let calls = 0;
  const fetcher = (async () => { calls += 1; return jsonResponse(issuePayload()); }) as typeof fetch;
  for (const endpoint of ['http://jira.example.test', 'https://user:pass@jira.example.test', 'https://jira.example.test/?token=secret']) {
    assert.throws(() => new JiraRestAdapter({ ...provider, endpoint }, { fetcher, environment }));
  }
  assert.equal(calls, 0);
});

test('surfaces Jira authorization, missing, and rate-limit responses without exposing credentials or bodies', async () => {
  const cases: Array<{ status: number; code: JiraReadErrorCode; retryAfter?: string; expectedRetryAfter?: number }> = [
    { status: 401, code: 'unauthorized' },
    { status: 403, code: 'forbidden' },
    { status: 404, code: 'not_found' },
    { status: 429, code: 'rate_limited', retryAfter: '999999', expectedRetryAfter: 300_000 },
  ];
  for (const item of cases) {
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return jsonResponse(`body contains ${token}`, item.status, item.retryAfter ? { 'retry-after': item.retryAfter } : {});
    }) as typeof fetch;
    await assert.rejects(makeAdapter(fetcher).getIssueResource('QA-42'), (error: unknown) => {
      assert.ok(error instanceof JiraReadError);
      assert.equal(error.code, item.code);
      assert.equal(error.status, item.status);
      assert.doesNotMatch(error.message, new RegExp(token));
      assert.doesNotMatch(error.message, new RegExp(email));
      assert.doesNotMatch(error.message, /body contains/);
      if (item.expectedRetryAfter !== undefined) assert.equal(error.retryAfterMs, item.expectedRetryAfter);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('maps Jira access and rate-limit errors to bounded shared-port failures', async () => {
  for (const [status, expectedCode, retryable] of [
    [401, 'provider_unavailable', false],
    [403, 'provider_unavailable', false],
    [404, 'not_found', false],
    [429, 'provider_unavailable', true],
  ] as const) {
    const fetcher = (async () => jsonResponse('sensitive Jira body', status, status === 429 ? { 'retry-after': '12' } : {})) as typeof fetch;
    const result = await makeAdapter(fetcher).getRequirements({
      project: { project_id: 'shop', environment_id: 'staging' },
      requirement_ids: ['QA-42'],
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, expectedCode);
      assert.equal(result.error.retryable, retryable);
      assert.equal(result.error.provider, 'jira');
      assert.doesNotMatch(result.error.message, /sensitive|token|qa-reader/);
      if (status === 429) assert.equal(result.error.retry_after_ms, 12_000);
    }
  }
});

test('surfaces timeouts, redirects, malformed JSON, and oversized response bodies as typed errors', async () => {
  const redirect = (async () => jsonResponse('', 302, { location: 'https://attacker.example.test/steal' })) as typeof fetch;
  await assert.rejects(makeAdapter(redirect).getIssueResource('QA-42'), (error: unknown) => error instanceof JiraReadError && error.code === 'redirect_refused');

  const malformed = (async () => jsonResponse('not JSON')) as typeof fetch;
  await assert.rejects(makeAdapter(malformed).getIssueResource('QA-42'), (error: unknown) => error instanceof JiraReadError && error.code === 'invalid_response');

  const oversized = (async () => jsonResponse('x'.repeat(100))) as typeof fetch;
  await assert.rejects(makeAdapter(oversized, { max_response_bytes: 32 }).getIssueResource('QA-42'), (error: unknown) => error instanceof JiraReadError && error.code === 'response_too_large');

  const timeoutFetcher = (async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal as AbortSignal;
    // AbortSignal.timeout() uses an unref'ed timer on Node 20. Keep the event
    // loop alive like a real pending network request while the mock waits for
    // the adapter's abort signal.
    const keepAlive = setTimeout(() => undefined, 1_000);
    const abort = () => {
      clearTimeout(keepAlive);
      reject(new DOMException('sensitive timeout text', 'TimeoutError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  })) as typeof fetch;
  await assert.rejects(makeAdapter(timeoutFetcher, { timeout_ms: 15 }).getIssueResource('QA-42'), (error: unknown) => {
    assert.ok(error instanceof JiraReadError);
    assert.equal(error.code, 'timeout');
    assert.doesNotMatch(error.message, /sensitive/);
    return true;
  });
});

test('rejects malformed and over-limit comment pagination and invalid page sizes', async () => {
  const badStartAt = (async () => jsonResponse({ startAt: 5, total: 1, comments: [] })) as typeof fetch;
  await assert.rejects(makeAdapter(badStartAt).getCommentsResource('QA-42'), (error: unknown) => error instanceof JiraReadError && error.code === 'invalid_response');

  const tooManyComments = (async () => jsonResponse({ startAt: 0, total: 1001, comments: [] })) as typeof fetch;
  await assert.rejects(makeAdapter(tooManyComments).getCommentsResource('QA-42'), (error: unknown) => error instanceof JiraReadError && error.code === 'pagination_limit');

  let calls = 0;
  const unused = (async () => { calls += 1; return jsonResponse(jiraCommentPagesFixture.first); }) as typeof fetch;
  await assert.rejects(makeAdapter(unused).getCommentsResource('QA-42', { page_size: 101 }), (error: unknown) => error instanceof JiraReadError && error.code === 'invalid_page_size');
  assert.equal(calls, 0);
});

test('requires both configured Basic-auth credentials and never calls the transport when either is missing', async () => {
  let calls = 0;
  const fetcher = (async () => { calls += 1; return jsonResponse(issuePayload()); }) as typeof fetch;
  const adapter = new JiraRestAdapter(provider, { fetcher, environment: { QA_JIRA_TOKEN: token } });
  await assert.rejects(adapter.getIssueResource('QA-42'), (error: unknown) => error instanceof JiraReadError && error.code === 'credentials_missing');
  assert.equal(calls, 0);
});

test('QA History reads only status from the exact stored Jira issue', async () => {
  const adapter = makeAdapter(async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, provider.endpoint);
    assert.equal(url.pathname, '/rest/api/3/issue/QA-42');
    assert.equal(url.search, '?fields=status');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'manual');
    return jsonResponse({ key: 'QA-42', fields: { status: { id: '3', name: 'Done' } } });
  });
  assert.equal(await adapter.getIssueWorkflowStatus('QA-42'), 'Done');
  const mismatch = makeAdapter(async () => jsonResponse({ key: 'QA-43', fields: {} }));
  await assert.rejects(mismatch.getIssueWorkflowStatus('QA-42'), { code: 'invalid_response' });
});
