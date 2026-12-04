import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { QaProjectIdentity } from '../src/qa/contracts/index.js';
import {
  JiraQaReportPublisher,
  QaReportPublicationError,
  QA_REPORT_PUBLICATION_OPERATION,
  type QaReportAuthorizationPort,
  type QaReportPublicationRequest,
  type QaReportWriteAuthorization,
} from '../src/qa/jira-report-publisher.js';
import type { JiraProviderConfig } from '../src/qa/jira/rest.js';
import type { QaReportArtifactRef } from '../src/qa/reporting.js';

const project: QaProjectIdentity = { project_id: 'storefront', environment_id: 'staging' };
const site = 'https://jira.example.atlassian.net';
const provider: JiraProviderConfig = { id: 'jira', endpoint: site, credential_env: 'JIRA_TOKEN' };
const refs: QaReportArtifactRef[] = [
  { format: 'markdown', path: '.umb/artifacts/.umb-managed/qa-reports/qa-run-1/report.md', sha256: 'a'.repeat(64), byte_length: 100 },
];
const now = new Date('2026-12-03T12:10:00.000Z');

function authorization(overrides: Partial<QaReportWriteAuthorization> = {}): QaReportWriteAuthorization {
  return {
    source: 'authenticated_host',
    explicit_human_approval: true,
    authorization_id: 'host-auth-1',
    authorized_at: '2026-12-03T12:09:00.000Z',
    issue_key: 'QA-123',
    site,
    operation: QA_REPORT_PUBLICATION_OPERATION,
    ...overrides,
  };
}

function request(overrides: Partial<QaReportPublicationRequest> = {}): QaReportPublicationRequest {
  return { project, issue_key: 'QA-123', site, summary: 'QA run qa-run-1 is executed. Coverage 2/2.', artifact_refs: refs, ...overrides };
}

function setup(fetcher: typeof fetch, consume?: QaReportAuthorizationPort['consume']) {
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const authIds: string[] = [];
  const authorizationPort: QaReportAuthorizationPort = {
    consume: async input => {
      authIds.push(input.authorization_id);
      return consume ? consume(input) : true;
    },
  };
  const recordingFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return fetcher(input, init);
  }) as typeof fetch;
  const publisher = new JiraQaReportPublisher({
    provider,
    authorization: authorizationPort,
    fetcher: recordingFetcher,
    environment: { JIRA_EMAIL: 'qa@example.com', JIRA_TOKEN: 'secret-token' },
    now: () => now,
  });
  return { publisher, calls, authIds };
}

function noComments(): Response {
  return new Response(JSON.stringify({ startAt: 0, total: 0, comments: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('default publication is local dry-run and performs no authorization or network calls', async () => {
  const harness = setup(async () => { throw new Error('network must not be called'); });
  const result = await harness.publisher.publish(request());
  assert.equal(result.status, 'dry_run');
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.authIds.length, 0);
  await assert.rejects(harness.publisher.publish(request({ site: 'https://example.atlassian.net.evil.com' })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'invalid_request');
});

test('write requires fresh exact issue, site, and operation authorization before network activity', async () => {
  const harness = setup(async () => noComments());
  await assert.rejects(harness.publisher.publish(request({ write: true })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'authorization_required');
  await assert.rejects(harness.publisher.publish(request({ write: true, authorization: authorization({ issue_key: 'QA-124' }) })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'authorization_denied');
  await assert.rejects(harness.publisher.publish(request({ write: true, authorization: authorization({ site: 'https://other.atlassian.net' }) })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'authorization_denied');
  await assert.rejects(harness.publisher.publish(request({ write: true, authorization: authorization({ operation: 'publish_screenshot' as typeof QA_REPORT_PUBLICATION_OPERATION }) })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'authorization_denied');
  await assert.rejects(harness.publisher.publish(request({ write: true, authorization: authorization({ authorized_at: '2026-12-03T12:00:00.000Z' }) })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'authorization_denied');
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.authIds.length, 0);
});

test('matching authorization is consumed once and publishes only a bounded summary comment', async () => {
  let postBody = '';
  const harness = setup(async (_input, init) => {
    if (init?.method === 'POST') {
      postBody = String(init.body);
      return new Response(JSON.stringify({ id: 77 }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    return noComments();
  });
  const result = await harness.publisher.publish(request({ write: true, authorization: authorization(), summary: 'QA run qa-run-1 is executed. JIRA_TOKEN=secret-token; Coverage 2/2.' }));
  assert.equal(result.status, 'published');
  if (result.status === 'published') assert.equal(result.comment_id, '77');
  assert.equal(harness.calls.filter(call => call.init?.method === 'POST').length, 1);
  assert.deepEqual(harness.authIds, ['host-auth-1']);
  const sent = JSON.parse(postBody) as { body: { content: Array<{ content?: Array<{ text?: string }> }> } };
  const sentText = sent.body.content.flatMap(item => item.content ?? []).map(item => item.text ?? '').join('\n');
  assert.match(sentText, /QA run qa-run-1 is executed/u);
  assert.match(sentText, /report\.md/u);
  assert.doesNotMatch(sentText, /secret-token|JIRA_TOKEN/u);
});

test('ambiguous writes are not retried, and a later authorized request checks the marker first', async () => {
  let storedMarker = '';
  let postCalls = 0;
  const harness = setup(async (_input, init) => {
    if (init?.method !== 'POST') {
      return new Response(JSON.stringify({
        startAt: 0,
        total: storedMarker ? 1 : 0,
        comments: storedMarker ? [{ id: 88, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: storedMarker }] }] } }] : [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    postCalls += 1;
    const parsed = JSON.parse(String(init.body)) as { body: { content: Array<{ content?: Array<{ text?: string }> }> } };
    storedMarker = parsed.body.content.flatMap(item => item.content ?? []).map(item => item.text ?? '').find(text => text.startsWith('QA-REPORT:')) ?? '';
    throw new Error('network disconnected after server accepted secret-token');
  });
  const first = await harness.publisher.publish(request({ write: true, authorization: authorization() }));
  assert.equal(first.status, 'ambiguous');
  assert.equal(postCalls, 1);
  if (first.status === 'ambiguous') assert.doesNotMatch(first.message, /secret-token/u);
  const second = await harness.publisher.publish(request({ write: true, authorization: authorization({ authorization_id: 'host-auth-2' }) }));
  assert.equal(second.status, 'already_published');
  assert.equal(postCalls, 1);
  if (second.status === 'already_published') assert.equal(second.comment_id, '88');
});

test('publisher rejects unconfigured Jira sites and missing credentials without disclosing values', async () => {
  const harness = setup(async () => noComments());
  await assert.rejects(harness.publisher.publish(request({ site: 'https://evil.example' })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'invalid_request');
  await assert.rejects(harness.publisher.publish(request({ artifact_refs: [{ ...refs[0]!, path: '/etc/passwd' }] })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'invalid_request');
  const missingCreds = new JiraQaReportPublisher({
    provider,
    authorization: { consume: async () => true },
    fetcher: async () => noComments(),
    environment: {},
    now: () => now,
  });
  await assert.rejects(missingCreds.publish(request({ write: true, authorization: authorization() })), (error: unknown) => error instanceof QaReportPublicationError && error.code === 'credentials_missing' && !error.message.includes('secret'));
  assert.equal(harness.calls.length, 0);
});
