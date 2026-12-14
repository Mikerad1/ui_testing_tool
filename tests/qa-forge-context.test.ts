import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/memory/store.js';
import { advanceForgeContext } from '../src/qa/forge-context-bridge.js';
import {
  createForgeContextClient, ForgeContextRequestSchema, forgeContextIdentity,
  FORGE_CONTEXT_MAX_BYTES, type ForgeContextResponse, type ForgeContextScope,
} from '../src/qa/forge-context.js';

const project = { project_id: 'synthetic', environment_id: 'test' };
const scope = {
  contract_version: 1, project, run_id: 'run-1', jira_issue_key: 'FIX-12',
  azure_devops_work_item_id: 42, context_revision: 'initial', connector_id: 'fixture',
} as const satisfies ForgeContextScope;
const options = { endpoint: 'https://forge.example.test/context', credential: 'A'.repeat(43) };
function ready(selected: ForgeContextScope, correlationId?: string): ForgeContextResponse {
  const item = { source_id: 'fixture', revision: '1', collected_at: '2026-12-14T06:00:00Z' };
  return {
    ...selected, idempotency_key: forgeContextIdentity(selected), status: 'ready',
    ...(correlationId ? { correlation_id: correlationId } : {}),
    context: {
      jira: { ...item, issue_key: 'FIX-12', summary: 'Synthetic requirement', description: 'Show the invoice status', url: 'https://jira.example.test/browse/FIX-12' },
      azure_devops: { ...item, source_id: 'ado-42', work_item_id: 42, title: 'Synthetic implementation', description: 'Show invoice status', url: 'https://dev.azure.com/test/project/_workitems/edit/42' },
      pull_requests: [{ ...item, source_id: 'pr-7', pull_request_id: '7', status: 'merged', title: 'Fix status', files: [{ path: 'src/status.ts', patch: '+ready', truncated: false }], url: 'https://dev.azure.com/test/project/_git/repo/pullrequest/7' }],
      warnings: [], limits: { max_bytes: FORGE_CONTEXT_MAX_BYTES, truncated: false, omitted_pull_requests: 0, omitted_diff_files: 0 },
    },
  };
}

test('gather and poll send exact IDs, stable idempotency and server-only authentication', async () => {
  const client = createForgeContextClient({ ...options, fetch: async (url, init) => {
    assert.equal(String(url), options.endpoint);
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${options.credential}`);
    const request = ForgeContextRequestSchema.parse(JSON.parse(String(init?.body)));
    assert.equal(request.idempotency_key, forgeContextIdentity(scope));
    assert.equal(request.jira_issue_key, 'FIX-12');
    assert.equal(request.azure_devops_work_item_id, 42);
    if (request.operation === 'gather') {
      return Response.json({ ...scope, idempotency_key: request.idempotency_key, status: 'pending', correlation_id: 'job-1', retry_after_ms: 500 }, { status: 202 });
    }
    assert.equal(request.correlation_id, 'job-1');
    return Response.json(ready(scope, 'job-1'));
  } });
  assert.equal((await client(scope)).status, 'pending');
  assert.deepEqual(await client(scope, 'job-1'), ready(scope, 'job-1'));
  assert.notEqual(forgeContextIdentity({ ...scope, context_revision: 'refresh' }), forgeContextIdentity(scope));
});

test('refuses mismatched scope, mismatched correlation, and malformed payloads', async () => {
  const response = ready(scope);
  assert.equal(response.status, 'ready');
  if (response.status !== 'ready') return;
  for (const result of [
    { ...response, run_id: 'different-run' },
    { ...response, correlation_id: 'different-job' },
    { ...response, context: { ...response.context, jira: { ...response.context.jira, issue_key: 'FIX-13' } } },
    { ...response, context: { ...response.context, jira: { ...response.context.jira, url: 'https://jira.example.test/browse/FIX-12?token=secret' } } },
    { ...response, unexpected: 'value' },
  ]) {
    const client = createForgeContextClient({ ...options, fetch: async () => Response.json(result) });
    const value = await client(scope, 'job-1');
    assert.equal(value.status === 'failed' ? value.errors[0]?.code : undefined, 'invalid_response');
  }
});

test('normalizes permission errors, transient failures and oversized streamed data', async () => {
  for (const [response, code, retryable] of [
    [new Response('arbitrary private body', { status: 403 }), 'permission_denied', false],
    [new Response('busy', { status: 429 }), 'provider_unavailable', true],
    [new Response('€'.repeat(FORGE_CONTEXT_MAX_BYTES / 2)), 'capacity_exceeded', false],
  ] as const) {
    const client = createForgeContextClient({ ...options, fetch: async () => response });
    const result = await client(scope);
    assert.equal(result.status, 'failed');
    if (result.status === 'failed') assert.deepEqual(result.errors, [{ source: 'transport', code, retryable }]);
  }
  assert.throws(() => createForgeContextClient({ ...options, endpoint: 'http://forge.example.test' }), /HTTPS/);
});

test('persists the correlation and validated result on the same exact run across restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'umb-forge-context-'));
  const file = path.join(dir, 'store.sqlite');
  let store = new Store(file, project.project_id);
  try {
    const run = store.qa.startRun({
      contract_version: 1, project, requirement_ids: [scope.jira_issue_key], source_refs: [],
      requested_by: 'fixture', requested_at: '2026-12-14T06:00:00Z', idempotency_key: 'synthetic-forge-run',
      azure_devops_work_item_id: 42, explicit_jira_selection: true,
    });
    const bound = { ...scope, run_id: run.run_id };
    const pending = {
      ...bound, idempotency_key: forgeContextIdentity(bound), status: 'pending', correlation_id: 'job-1', retry_after_ms: 500,
    } as const;
    assert.deepEqual(await advanceForgeContext(store.qa, async () => pending, bound), pending);
    store.close();
    store = new Store(file, project.project_id);
    const result = await advanceForgeContext(store.qa, async (selected, correlationId) => {
      assert.equal(correlationId, 'job-1');
      return ready(selected, correlationId);
    }, bound);
    assert.deepEqual(result, ready(bound, 'job-1'));
    assert.deepEqual(await advanceForgeContext(store.qa, async () => assert.fail('ready receipt avoids another fetch'), bound), result);
    assert.throws(() => store.qa.getForgeContext({ ...bound, azure_devops_work_item_id: 43 }), /exact tickets/);
    assert.throws(() => store.qa.getForgeContext({ ...bound, connector_id: 'unrelated' }), /different request/);
    assert.throws(() => store.qa.getForgeContext({ ...bound, project: { ...project, environment_id: 'elsewhere' } }), /not found/);
    assert.equal(store.qa.getForgeContext({ ...bound, context_revision: 'refresh' }), null);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
