import { test } from 'node:test';
import assert from 'node:assert/strict';
import { XrayCloudPublisher, zipXrayFeatures } from '../src/qa/xray-cloud.js';

const feature = (scenario_id: string) => ({ scenario_id, title: `Scenario ${scenario_id}`, feature: `@REQ-DEMO-1\nFeature: QA\n  Scenario: ${scenario_id}\n    Given a fixture\n    When I continue\n    Then it passes\n` });

test('Xray Cloud authenticates separately and imports one feature archive into the selected project', async () => {
  const calls: Array<{ url: string; method: string; authorization?: string; body?: BodyInit | null }> = [];
  const publisher = new XrayCloudPublisher({
    endpoint: 'https://xray.cloud.getxray.app',
    client_id: 'fixture-client',
    api_key: 'fixture-secret',
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET', authorization: new Headers(init?.headers).get('authorization') ?? undefined, body: init?.body });
      if (url.endsWith('/api/v2/authenticate')) return new Response(JSON.stringify('fixture-token'), { status: 200 });
      return new Response(JSON.stringify({ issues: [{ key: 'XRAY-100' }, { key: 'XRAY-101' }] }), { status: 200 });
    }) as typeof fetch,
  });
  const result = await publisher.importFeatures('DEMO', 'DEMO-1', [feature('scenario-a'), feature('scenario-b')]);
  assert.deepEqual(result, { status: 'completed', test_keys: ['XRAY-100', 'XRAY-101'], summary: 'Xray imported 2 Cucumber scenario Test(s) into project DEMO.' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[1]!.url, 'https://xray.cloud.getxray.app/api/v2/import/feature?projectKey=DEMO');
  assert.equal(calls[1]!.authorization, 'Bearer fixture-token');
  assert(calls[1]!.body instanceof FormData);
  const zip = zipXrayFeatures([feature('scenario-a'), feature('scenario-b')]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50, 'feature archive has a valid ZIP local-file header');
  assert(zip.includes(Buffer.from('scenario-a.feature')));
  assert(zip.includes(Buffer.from('scenario-b.feature')));
});

test('Xray Cloud auth failures do not write, while partial and unknown import outcomes are ambiguous', async () => {
  let importCalls = 0;
  const authFailure = new XrayCloudPublisher({
    endpoint: 'https://xray.cloud.getxray.app', client_id: 'id', api_key: 'secret',
    fetcher: (async () => new Response('denied', { status: 401 })) as typeof fetch,
  });
  assert.equal((await authFailure.importFeatures('DEMO', 'DEMO-1', [feature('scenario-a')])).status, 'failed');

  const partial = new XrayCloudPublisher({
    endpoint: 'https://xray.cloud.getxray.app', client_id: 'id', api_key: 'secret',
    fetcher: (async input => {
      if (String(input).endsWith('/authenticate')) return new Response(JSON.stringify('token'), { status: 200 });
      importCalls += 1;
      return new Response(JSON.stringify({ issues: [{ key: 'XRAY-101' }] }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal((await partial.importFeatures('DEMO', 'DEMO-1', [feature('scenario-a'), feature('scenario-b')])).status, 'ambiguous');

  const timeout = new XrayCloudPublisher({
    endpoint: 'https://xray.cloud.getxray.app', client_id: 'id', api_key: 'secret',
    fetcher: (async input => {
      if (String(input).endsWith('/authenticate')) return new Response(JSON.stringify('token'), { status: 200 });
      importCalls += 1;
      throw new Error('fixture connection lost after request dispatch');
    }) as typeof fetch,
  });
  const unknown = await timeout.importFeatures('DEMO', 'DEMO-1', [feature('scenario-a')]);
  assert.equal(unknown.status, 'ambiguous');
  assert.match(unknown.summary, /will not be replayed automatically/u);
  assert.equal(importCalls, 2);
});
