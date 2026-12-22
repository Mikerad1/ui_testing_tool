import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../src/config/config.js';
import { qaConfigSchema } from '../src/config/qa.js';
import { Store } from '../src/memory/store.js';
import { QaProjectRuntime, type QaExecutionBridge, type QaRuntimeScheduler } from '../src/qa/runtime.js';
import type { QaProjectIdentity, Scenario, SourceRef } from '../src/qa/contracts/index.js';
import { QaHostScenarioInputSchema } from '../src/qa/contracts/index.js';
import type { ContextPackTokenCounter } from '../src/qa/context-pack-builder.js';
import { ContextPackBuildResultSchema } from '../src/qa/context-pack-builder.js';
import { pullRequestFixture, revisions } from './fixtures/qa-azure-devops.js';

const environment = {
  JIRA_EMAIL: 'qa-fixture@example.test',
  JIRA_TOKEN: 'jira-fixture-token',
  ADO_TOKEN: 'ado-fixture-token',
};

class ManualScheduler implements QaRuntimeScheduler {
  readonly tasks: Array<{ run_id: string; task: () => Promise<void> }> = [];
  enqueue(run_id: string, task: () => Promise<void>): void { this.tasks.push({ run_id, task }); }
  async runAll(): Promise<void> { while (this.tasks.length) await this.tasks.shift()!.task(); }
  async drain(): Promise<void> { await this.runAll(); }
}

function projectConfig(): Config {
  const qa = qaConfigSchema.parse({
    enabled: true,
    sources: {
      allowed_providers: ['jira', 'azure_devops'],
      providers: [
        { id: 'jira', endpoint: 'https://jira.example.test/rest/api/3', credential_env: 'JIRA_TOKEN', acceptance_criteria_field_ids: ['customfield_10000'] },
        { id: 'azure_devops', endpoint: 'https://dev.azure.com/fabrikam', credential_env: 'ADO_TOKEN' },
      ],
      project_repository_mappings: [{ project_id: 'DEMO', repositories: [{ provider: 'azure_devops', project_id: 'ADO Project', repository: 'sample-repo' }] }],
    },
    model: { endpoint: 'http://127.0.0.1:9124/generate' },
    execution: { environments: [{ id: 'staging', base_url: 'http://127.0.0.1:9123', classification: 'staging', safe_test_data: true }] },
  });
  return {
    version: 1,
    project: { id: 'qa-runtime', name: 'QA runtime fixture', base_url: 'http://127.0.0.1:9123' },
    server: { host: '127.0.0.1', port: 7123, auth: { mode: 'token', token_env: 'UMB_MCP_TOKEN' } },
    browser: { headless: true, ignore_https_errors: false, viewport: { width: 1280, height: 800 }, allowed_origins: ['http://127.0.0.1:9123'], diagnostics: { console_errors: false, page_errors: false, failed_requests: false, http_errors: false, capacity: 100 } },
    memory: { database: ':memory:', environment: 'staging', persistent_learning_writes: false, trust_yaml_seeds: false },
    knowledge: { path: './knowledge' },
    qa,
  } as Config;
}

function fakeFetch(options: { noMergedPullRequest?: boolean | (() => boolean); unmergedPullRequest?: boolean; workItemKeys?: string[]; workItemDescription?: string; github?: boolean; jiraDescription?: string; jiraComments?: boolean } = {}) {
  const calls: string[] = [];
  const noMerged = () => typeof options.noMergedPullRequest === 'function' ? options.noMergedPullRequest() : options.noMergedPullRequest;
  const pullRequest = pullRequestFixture({ id: 101, title: 'DEMO-1: checkout acceptance criteria', description: 'Exact linked change for DEMO-1', sourceRefName: 'refs/heads/feature/DEMO-1-checkout', commits: [{ commitId: revisions.source, comment: 'Implement DEMO-1 support' }], mergeRevision: revisions.squash });
  const unmergedPullRequest = pullRequestFixture({ id: 102, title: 'DEMO-1: pending checkout', description: 'Exact linked change for DEMO-1', status: 'active', sourceRefName: 'refs/heads/feature/DEMO-1-pending', commits: [{ commitId: revisions.source, comment: 'Implement DEMO-1 support' }] });
  const fetcher: typeof fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    calls.push(`${init?.method ?? 'GET'} ${url.href}`);
    if (url.hostname === 'api.github.com' && options.github) {
      if (url.pathname.startsWith('/search/')) return json({ total_count: 0, items: [] });
      const pull = { number: 101, title: 'DEMO-1 DEMO-2 DEMO-3 DEMO-4: checkout', body: null, state: 'closed', merged_at: '2026-12-02T10:00:00Z', merge_commit_sha: 'a'.repeat(40), html_url: 'https://github.com/acme/shop/pull/101', base: { sha: 'b'.repeat(40) }, head: { sha: 'c'.repeat(40), ref: 'feature/checkout' } };
      if (url.pathname === '/repos/acme/shop/pulls') return json([pull]);
      if (url.pathname === '/repos/acme/shop/pulls/101') return json(pull);
      if (url.pathname === '/repos/acme/shop/pulls/101/files') return json([]);
      return json({ message: 'not found' }, 404);
    }
    if (url.hostname === 'jira.example.test') {
      const commentKey = url.pathname.match(/\/issue\/(DEMO-[0-9]+)\/comment$/)?.[1];
      if (commentKey) {
        assert.equal(url.searchParams.get('orderBy'), '-created');
        assert.equal(url.searchParams.get('maxResults'), '5');
        if (options.jiraComments && commentKey === 'DEMO-2') return json({ message: 'provider credentials' }, 403);
        const comments = options.jiraComments ? [
          { id: '7', body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [
            { type: 'text', text: `Discussion for ${commentKey}: refund copy differs on mobile. Password=fixture-secret` },
          ] }] } },
          { id: '8', body: `QA-REPORT:${'a'.repeat(64)} Historical report` },
          { id: '9', body: 'note '.repeat(400) },
        ] : [];
        return json({ startAt: 0, total: comments.length, comments });
      }
      const key = url.pathname.match(/\/issue\/(DEMO-[0-9]+)$/)?.[1] ?? 'DEMO-1';
      return json({
        id: String(Number(key.slice(5)) + 1000), key, fields: {
          summary: 'Checkout confirmation is traceable',
          description: options.jiraDescription ?? (options.workItemKeys ? `Acceptance Criteria:\n- A valid checkout shows confirmation for ${key}.` : 'Acceptance Criteria:\n- A valid checkout shows confirmation.\n- An invalid checkout shows an error.'),
          customfield_10000: null,
          issuetype: { name: 'Story' }, status: { name: 'Done' },
          created: '2026-12-01T10:00:00.000Z', updated: '2026-12-02T10:00:00.000Z', resolutiondate: null,
          parent: null, subtasks: options.workItemKeys ? [{ id: '1004', key: 'DEMO-4' }] : [], issuelinks: [],
        },
      });
    }
    if (url.hostname === 'dev.azure.com') {
      const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const apiIndex = segments.indexOf('_apis');
      const apiRoute = segments.slice(apiIndex + 1);
      if (apiRoute[0] === 'wit' && apiRoute[1] === 'workitems' && apiRoute[2]) {
        return json({
          id: Number(apiRoute[2]),
          fields: { 'System.Title': 'DEMO-1: checkout confirmation', 'System.Description': options.workItemDescription ?? options.workItemKeys?.join(', ') ?? 'Implementation for DEMO-1.' },
          relations: noMerged() ? [] : [{ rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: `vstfs:///Git/PullRequestId/project-guid%2Frepo-guid%2F${options.unmergedPullRequest ? '102' : '101'}` }],
        });
      }
      if (apiRoute[0] === 'git' && apiRoute[1] === 'repositories' && apiRoute[2] === 'repo-guid' && apiRoute[3] === 'pullRequests' && ['101', '102'].includes(apiRoute[4] ?? '')) {
        const pr = apiRoute[4] === '102' ? unmergedPullRequest : pullRequest;
        return json({
          ...pr,
          repository: { id: 'repo-guid', name: 'sample-repo', project: { id: 'project-guid', name: 'ADO Project' } },
          workItemRefs: [{ id: 12345 }],
        });
      }
      const route = segments.slice(apiIndex + 4);
      if (route[0] === 'pullrequests' && route.length === 1) return json({ value: noMerged() ? [] : [pullRequest] });
      if (route[0] === 'pullrequests' && route[1] && route[2] === 'iterations' && route.length === 3) {
        return json({ value: [{ id: 3, commonRefCommit: { commitId: revisions.base }, sourceRefCommit: { commitId: revisions.source }, targetRefCommit: { commitId: revisions.base } }] });
      }
      if (route[0] === 'pullrequests' && route[1] && route[2] === 'iterations' && route.at(-1) === 'changes') return json({ changeEntries: [], nextSkip: 0, nextTop: 0 });
      if (route[0] === 'pullrequests' && route[1] && route[2] === 'threads') return json({ value: [] });
      if (route[0] === 'pullrequests' && route[1] && route.length === 2) return json(pullRequest);
      if (route[0] === 'commits' && route[1]) return json({ commitId: route[1] });
      if (route[0] === 'items') return json({ content: 'checkout changed', contentMetadata: { isBinary: false } });
      return json({ message: 'not found' }, 404);
    }
    throw new Error(`Unexpected fixture endpoint ${url.href}`);
  };
  return { fetcher, calls, setJiraDescription: (description: string) => { options.jiraDescription = description; } };
}

function scenarioFrom(id: string, project: QaProjectIdentity, requirementIds: string[], sourceRefs: SourceRef[], revision: number, title: string): Scenario {
  const requirementId = requirementIds[0]!;
  const prefix = id.replace(/[^A-Za-z0-9._:-]/g, '-');
  return {
    scenario_id: id,
    revision,
    content_hash: 'a'.repeat(64),
    project,
    title,
    description: 'Check the observable checkout result.',
    requirement_ids: requirementIds,
    source_refs: sourceRefs,
    steps: [
      { step_id: `${prefix}-given`, keyword: 'given', instruction: 'A checkout form is open.', requirement_ids: [requirementId] },
      { step_id: `${prefix}-when`, keyword: 'when', instruction: 'The user submits the form.', requirement_ids: [requirementId] },
      { step_id: `${prefix}-then`, keyword: 'then', instruction: 'The expected result is visible.', requirement_ids: [requirementId] },
    ],
    tags: ['@qa21'],
    test_type: 'positive',
    confidence: 0.9,
    provenance: { method: 'derived', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: sourceRefs },
  };
}

function hostScenarioInput(scenario: Scenario) {
  return QaHostScenarioInputSchema.parse(Object.fromEntries(
    Object.entries(scenario).filter(([key]) =>
      !['project', 'revision', 'content_hash', 'source_refs', 'provenance'].includes(key)),
  ));
}

function hostScenariosFromContext(payload: unknown, project: QaProjectIdentity, prefix: string) {
  const build = ContextPackBuildResultSchema.parse(payload);
  const requirementIds = [...new Set(build.batches.flatMap(batch =>
    batch.context.requirements.map(requirement => requirement.requirement_id)))];
  const sourceRefs = build.batches.flatMap(batch => batch.context.source_refs);
  return requirementIds.map((requirementId, index) => hostScenarioInput(
    scenarioFrom(`${prefix}-scenario-${index + 1}`, project, [requirementId], sourceRefs, 1,
      `Verify clarified requirement ${index + 1}`),
  ));
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function decisionFor(input: { project: QaProjectIdentity; run_id: string; revision: string; scenarios: readonly Scenario[]; decision: 'approve_and_execute' | 'request_changes' | 'reject'; key: string }): any {
  const now = '2026-12-03T12:05:00.000Z';
  const first = input.scenarios[0]!;
  return {
    decision_id: `decision-${input.key}`,
    project: input.project,
    generation_run_id: input.run_id,
    scenario_set_revision: input.revision,
    scenario_revisions: input.scenarios.map(scenario => ({ scenario_id: scenario.scenario_id, revision: scenario.revision, content_hash: scenario.content_hash })),
    selected_scenario_ids: input.decision === 'approve_and_execute' ? [first.scenario_id] : input.scenarios.map(scenario => scenario.scenario_id),
    decision: input.decision,
    feedback: input.decision === 'request_changes' ? [{ scenario_id: first.scenario_id, requirement_id: first.requirement_ids[0], comment: 'Make the confirmation assertion explicit.' }] : [],
    rationale: 'Fixture review decision.',
    confidence: 1,
    provenance: { method: 'human_authored', recorded_at: now, source_refs: first.source_refs },
    idempotency_key: `decision-key-${input.key}`,
    decided_at: now,
    ...(input.decision === 'approve_and_execute' ? { host_authorization: { source: 'authenticated_host', explicit_human_approval: true, authorization_id: `auth-${input.key}`, authorized_at: now } } : {}),
  };
}

async function fixture(overrides: { noMergedPullRequest?: boolean | (() => boolean); unmergedPullRequest?: boolean; bridge?: QaExecutionBridge; contextLimit?: number; hostGenerated?: boolean; workItemKeys?: string[]; workItemDescription?: string; github?: boolean; jiraDescription?: string; jiraComments?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qa-runtime-'));
  const store = new Store(':memory:', 'qa-runtime', 'staging');
  const config = projectConfig();
  if (overrides.contextLimit !== undefined) {
    config.qa!.limits.max_context_tokens = overrides.contextLimit;
    config.qa!.limits.reserved_output_tokens = 100;
    config.qa!.limits.max_input_tokens_per_run = 6_000;
  }
  if (overrides.github) {
    config.qa!.sources!.allowed_providers = ['jira', 'github'];
    config.qa!.sources!.providers = [config.qa!.sources!.providers[0]!, { id: 'github', endpoint: 'https://api.github.com' }];
    config.qa!.sources!.project_repository_mappings = [{ project_id: 'DEMO', repositories: [{ provider: 'github', project_id: 'acme', repository: 'shop' }] }];
  }
  const scheduler = new ManualScheduler();
  const providers = fakeFetch({ noMergedPullRequest: overrides.noMergedPullRequest, unmergedPullRequest: overrides.unmergedPullRequest, workItemKeys: overrides.workItemKeys, workItemDescription: overrides.workItemDescription, github: overrides.github, jiraDescription: overrides.jiraDescription, jiraComments: overrides.jiraComments });
  let generationCalls = 0;
  const generation = {
    async generate(input: { project: QaProjectIdentity; request: any; context: any; context_batches?: any[]; prior_scenarios: Scenario[]; feedback: Array<{ scenario_id: string }> }) {
      generationCalls += 1;
      let scenarios: Scenario[];
      if (input.feedback.length) {
        const targets = new Set(input.feedback.map(item => item.scenario_id));
        scenarios = input.prior_scenarios.map(prior => targets.has(prior.scenario_id)
          ? { ...structuredClone(prior), revision: prior.revision + 1, title: `${prior.title} (revised)`, description: `${prior.description} Updated per reviewer feedback.`, content_hash: 'b'.repeat(64) }
          : structuredClone(prior));
      } else {
        const contexts = input.context_batches?.length ? input.context_batches : [input.context];
        const requirements = [...new Map(contexts.flatMap(context => context.requirements).map(requirement => [requirement.requirement_id, requirement])).values()];
        scenarios = requirements.map((requirement, index) => scenarioFrom(`fixture-scenario-${generationCalls}-${index + 1}`, input.project, [requirement.requirement_id], contexts.flatMap(context => context.source_refs), 1, `Verify ${requirement.title}`));
      }
      const contexts = input.context_batches?.length ? input.context_batches : [input.context];
      const requirementIds = [...new Set(contexts.flatMap(context => context.requirements.map((requirement: any) => requirement.requirement_id)))];
      const covered = [...new Set(scenarios.flatMap(scenario => scenario.requirement_ids))].filter(id => requirementIds.includes(id));
      const uncovered = requirementIds.filter(id => !covered.includes(id));
      const batchCount = input.context_batches?.length ?? 1;
      return { ok: true as const, value: {
        scenario_set_revision: `fixture-set-${generationCalls}`,
        scenarios,
        coverage: { total_requirements: requirementIds.length, covered_requirement_ids: covered, uncovered_requirement_ids: uncovered, coverage_percent: requirementIds.length ? Math.round(covered.length * 10_000 / requirementIds.length) / 100 : 0 },
        token_usage: { input_tokens: 120 * batchCount, output_tokens: 80 * batchCount, generation_batch_count: batchCount },
      } };
    },
  };
  const runtime = new QaProjectRuntime({ config, store, projectRoot: root, host_generated: overrides.hostGenerated }, {
    fetch: providers.fetcher,
    ...(!overrides.hostGenerated ? { generation } : {}),
    environment: { ...process.env, ...environment },
    scheduler,
    ...(overrides.contextLimit !== undefined ? { token_counter: { measure: (text: string) => ({ tokens: text.length, mode: 'exact' as const }) } satisfies ContextPackTokenCounter } : {}),
    ...(overrides.bridge ? { executionBridge: overrides.bridge } : {}),
  });
  return { root, store, config, scheduler, runtime, providers, generationCalls: () => generationCalls };
}

test('host-generated runs accept legacy qa.model configuration without calling its endpoint', async () => {
  const f = await fixture({ hostGenerated: true });
  try {
    assert.equal(f.config.qa?.model?.endpoint, 'http://127.0.0.1:9124/generate', 'older configuration remains parseable');
    const started = f.runtime.start({ issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'host-no-model', requested_at: '2026-12-03T12:00:00.000Z' });
    await f.scheduler.runAll();
    assert.equal(f.runtime.status({ run_id: started.run_id, environment_id: 'staging' }).lifecycle.generation_status, 'awaiting_generation');
    assert.equal(f.providers.calls.filter(call => call.includes('/generate')).length, 0, 'the configured legacy endpoint is never called in host-generation mode');
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('direct-provider host generation keeps same-run clarifications, blocks validation until answered, rejects stale answers after context refresh, and returns answers to the agent', async () => {
  const f = await fixture({ hostGenerated: true });
  try {
    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const started = f.runtime.start({
      issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging',
      idempotency_key: 'host-clarification', requested_at: '2026-12-03T12:00:00.000Z',
    });
    await f.scheduler.runAll();

    const context = { session_id: 'clarification-agent', max_response_bytes: 64 * 1024, max_page_size: 20 };
    const contextStage = f.store.qa.readStageResult(project, started.run_id, 'context_pack')!;
    const scenarios = hostScenariosFromContext(contextStage.payload, project, 'initial');
    const questions = ['Which confirmation state should be visible?', 'Should this also cover the mobile checkout?'];

    f.store.qa.recordQaClarificationQuestions(project, started.run_id, contextStage.payload_hash, questions);
    const beforeAnswer = await f.runtime.workflowPort.result(
      { contract_version: 1, project, run_id: started.run_id, section: 'summary' }, context);
    assert.deepEqual(beforeAnswer.result.unresolved_questions, questions);
    assert.equal(beforeAnswer.result.clarifications?.every(question => !question.answer), true);

    const blocked = await f.runtime.workflowPort.validate({
      contract_version: 1, project, run_id: started.run_id,
      context_revision: contextStage.payload_hash,
      scenario_set_revision: 'clarification-set-1', scenarios,
    }, context);
    assert.equal(blocked.valid, false);
    assert.equal(blocked.diagnostics[0]?.code, 'error_pending_clarification');

    const clarifications = f.store.qa.getQaClarifications(project, started.run_id);
    f.store.qa.saveQaClarificationResponse(project, started.run_id, clarifications[0]!.id,
      'Keep the confirmation visible after checkout.');
    f.store.qa.saveQaClarificationResponse(project, started.run_id, clarifications[1]!.id,
      'Yes, include the mobile checkout flow.');

    f.store.qa.saveQaClarificationResponse(project, started.run_id, clarifications[0]!.id, 'Keep the confirmation visible after checkout.');
    assert.throws(() => f.store.qa.saveQaClarificationResponse(project, started.run_id, clarifications[0]!.id, 'Conflicting answer.'), /already has a saved response/);
    const afterAnswer = await f.runtime.workflowPort.result(
      { contract_version: 1, project, run_id: started.run_id, section: 'summary' }, context);
    assert.deepEqual(afterAnswer.result.unresolved_questions, []);
    assert.deepEqual(afterAnswer.result.clarifications?.map(question => question.answer), [
      'Keep the confirmation visible after checkout.',
      'Yes, include the mobile checkout flow.',
    ]);

    f.providers.setJiraDescription(
      'Acceptance Criteria:\n- A valid checkout keeps its confirmation visible for 60 seconds.\n- An invalid checkout shows an error.',
    );
    await f.runtime.workflowPort.refreshContext!({
      contract_version: 1, project, run_id: started.run_id, request_id: 'clarification-context-refresh',
    }, context);
    await f.scheduler.runAll();

    const refreshedStage = f.store.qa.readStageResult(project, started.run_id, 'context_pack')!;
    assert.notEqual(refreshedStage.payload_hash, contextStage.payload_hash);
    assert.deepEqual(f.store.qa.getQaClarifications(project, started.run_id), []);
    assert.throws(
      () => f.store.qa.saveQaClarificationResponse(project, started.run_id, clarifications[0]!.id, 'Late old answer.'),
      /This clarification changed/,
    );
    assert.throws(
      () => f.store.qa.recordQaClarificationQuestions(project, started.run_id, contextStage.payload_hash, ['Stale question']),
      /stale QA context revision/,
    );

    const refreshedQuestions = ['Which confirmation should remain visible after the change?'];
    f.store.qa.recordQaClarificationQuestions(project, started.run_id, refreshedStage.payload_hash, refreshedQuestions);
    const refreshedScenarios = hostScenariosFromContext(refreshedStage.payload, project, 'refreshed');
    const refreshedClarifications = f.store.qa.getQaClarifications(project, started.run_id);

    const blockedAgain = await f.runtime.workflowPort.validate({
      contract_version: 1, project, run_id: started.run_id,
      context_revision: refreshedStage.payload_hash,
      scenario_set_revision: 'clarification-set-2', scenarios: refreshedScenarios,
    }, context);
    assert.equal(blockedAgain.valid, false);
    assert.equal(blockedAgain.diagnostics[0]?.code, 'error_pending_clarification');

    f.store.qa.saveQaClarificationResponse(project, started.run_id, refreshedClarifications[0]!.id,
      'Keep the confirmation visible for at least 60 seconds.');
    const refreshedResult = await f.runtime.workflowPort.result(
      { contract_version: 1, project, run_id: started.run_id, section: 'summary' }, context);
    assert.deepEqual(refreshedResult.result.unresolved_questions, []);
    assert.equal(refreshedResult.result.clarifications?.[0]?.answer,
      'Keep the confirmation visible for at least 60 seconds.');

    const validated = await f.runtime.workflowPort.validate({
      contract_version: 1, project, run_id: started.run_id,
      context_revision: refreshedStage.payload_hash,
      scenario_set_revision: 'clarification-set-2', scenarios: refreshedScenarios,
    }, context);
    assert.equal(validated.valid, true, JSON.stringify(validated.diagnostics));
    assert.equal(validated.scenario_set_revision, 'clarification-set-2');
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('MCP start validates the Azure DevOps work item before persistence and binds it to request identity', async () => {
  const f = await fixture();
  try {
    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const context = { session_id: 'qa-runtime-test', max_response_bytes: 64 * 1024, max_page_size: 20 };
    await assert.rejects(f.runtime.workflowPort.start({ contract_version: 1, project, issue_key: 'DEMO-1', request_id: 'mcp-ado-start' }, context), /azure_devops_work_item_id/i);
    assert.equal(f.store.qa.getRunByIdempotencyKey(project, 'mcp-ado-start'), null, 'missing ID is rejected before a run is persisted');

    const request = { contract_version: 1 as const, project, issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, request_id: 'mcp-ado-start' };
    const started = await f.runtime.workflowPort.start(request, context);
    const repeated = await f.runtime.workflowPort.start(request, context);
    assert.equal(repeated.run_id, started.run_id);
    assert.equal(repeated.created, false);
    await assert.rejects(f.runtime.workflowPort.start({ ...request, azure_devops_work_item_id: 54321 }, context), /different Jira selection or Azure DevOps work item/i);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('MCP Jira work-item start reaches review with compound identifiers in the acceptance criteria', async () => {
  const identifiers = Array.from({ length: 20 }, (_, i) => `inv-${i}`).join(' ');
  const f = await fixture({ jiraDescription: `Acceptance Criteria:\n- Checkout displays ${identifiers}.` });
  try {
    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const context = { session_id: 'qa-runtime-search', max_response_bytes: 64 * 1024, max_page_size: 20 };
    const started = await f.runtime.workflowPort.start({
      contract_version: 1, project, issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, request_id: 'mcp-compound-query',
    }, context);
    await f.scheduler.runAll();
    const status = f.runtime.status({ run_id: started.run_id, environment_id: 'staging' });
    assert.equal(status.lifecycle.status, 'awaiting_review', JSON.stringify(status));
    const result = f.runtime.result({ run_id: started.run_id, environment_id: 'staging', page_size: 10 });
    assert.equal(result.coverage.total_requirements, 1);
    assert.equal(result.scenarios.length, 1);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('QA runtime composes fake Jira, verified Azure DevOps and fake generation providers with durable async workflow', async () => {
  const prepared: string[][] = [];
  let executionReport: Array<{ scenario_id: string; status: 'passed'; summary: string; evidence_refs: Array<{ run_id: string; evidence_id: string }> }> = [];
  const bridge: QaExecutionBridge = {
    prepare: ({ manifest, scenarios }) => { prepared.push([...manifest.decision.selected_scenario_ids]); return { handoff_id: `handoff-${scenarios[0]?.scenario_id}` }; },
    report: () => executionReport,
  };
  const f = await fixture({ bridge });
  try {
    const learningNodeCount = f.store.stats().nodes;
    const request = { issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'start-demo-1', requested_at: '2026-12-03T12:00:00.000Z', max_scenarios: 20, max_evidence_chunks: 50 };
    const started = f.runtime.start(request);
    assert.equal(started.created, true);
    assert.equal(f.runtime.start(request).created, false, 'same start request returns the persisted run');
    assert.equal(f.scheduler.tasks.length, 1, 'the provider work is queued independently of the start call');
    const running = f.runtime.status({ run_id: started.run_id, environment_id: 'staging' });
    assert.equal(running.lifecycle.status, 'generating');
    await f.scheduler.runAll();

    const firstPage = f.runtime.result({ run_id: started.run_id, environment_id: 'staging', page_size: 1 });
    assert.equal(firstPage.scenarios.length, 1, JSON.stringify(f.runtime.status({ run_id: started.run_id, environment_id: 'staging' })));
    assert.equal(firstPage.coverage.total_requirements, 2);
    assert(firstPage.next_cursor);
    const secondPage = f.runtime.result({ run_id: started.run_id, environment_id: 'staging', page_size: 1, cursor: firstPage.next_cursor });
    assert.equal(secondPage.scenarios.length, 1);
    assert.equal(secondPage.next_cursor, undefined);
    assert.equal('evidence' in firstPage, false, 'MCP result never exposes the context pack');
    const allIds = [...firstPage.scenarios, ...secondPage.scenarios].map(scenario => scenario.scenario_id);
    const details = f.runtime.scenarioPage({ run_id: started.run_id, environment_id: 'staging', scenario_ids: allIds });
    assert(details.scenario_set_revision);
    assert.equal(details.scenarios.length, 2);
    assert.equal(details.scenarios[0]?.steps[0]?.keyword, 'given');

    const exported = await f.runtime.exportDraft({ run_id: started.run_id, environment_id: 'staging' });
    assert.equal(exported.reused, false);
    const repeatedExport = await f.runtime.exportDraft({ run_id: started.run_id, environment_id: 'staging' });
    assert.equal(repeatedExport.reused, true);
    assert.match(await readFile(path.join(f.root, exported.feature_files[0]!), 'utf8'), /^Feature:/);
    assert.match(await readFile(path.join(f.root, exported.coverage_file), 'utf8'), /"coverage_percent": 100/);

    const changed = decisionFor({ project: { project_id: 'qa-runtime', environment_id: 'staging' }, run_id: started.run_id, revision: details.scenario_set_revision!, scenarios: details.scenarios, decision: 'request_changes', key: 'changes' });
    const revisionRequest = await f.runtime.review({ run_id: started.run_id, environment_id: 'staging', decision: changed });
    assert.equal(revisionRequest.created, true);
    await f.scheduler.runAll();
    const revised = f.runtime.scenarioPage({ run_id: started.run_id, environment_id: 'staging', scenario_ids: allIds });
    assert.notEqual(revised.scenario_set_revision, details.scenario_set_revision);
    assert.equal(revised.scenarios[0]?.revision, 2);
    assert.equal(revised.scenarios[1]?.content_hash, details.scenarios[1]?.content_hash, 'an unaffected scenario stays byte-for-byte unchanged');
    const cumulativeUsage = f.store.qa.getRun({ project_id: 'qa-runtime', environment_id: 'staging' }, started.run_id).token_usage;
    assert.equal(cumulativeUsage.input_tokens, 240, 'provider input tokens from initial and targeted generation remain cumulative');
    assert.equal(cumulativeUsage.output_tokens, 160, 'provider output tokens from initial and targeted generation remain cumulative');
    assert.equal(cumulativeUsage.generation_batch_count, 2, 'revision batch calls remain visible in cumulative usage');

    const staleApproval = decisionFor({ project: { project_id: 'qa-runtime', environment_id: 'staging' }, run_id: started.run_id, revision: details.scenario_set_revision!, scenarios: details.scenarios, decision: 'approve_and_execute', key: 'stale' });
    await assert.rejects(f.runtime.review({ run_id: started.run_id, environment_id: 'staging', decision: staleApproval }));
    const approval = decisionFor({ project: { project_id: 'qa-runtime', environment_id: 'staging' }, run_id: started.run_id, revision: revised.scenario_set_revision!, scenarios: revised.scenarios, decision: 'approve_and_execute', key: 'approved' });
    const approved = await f.runtime.review({ run_id: started.run_id, environment_id: 'staging', decision: approval });
    assert.equal(approved.handoff?.scenario_ids.length, 1);
    assert.deepEqual(prepared, [approval.selected_scenario_ids]);

    const subject = f.store.applicationSubject()!.id;
    const assertion = f.store.recordAssertion({ session_id: 'qa-runtime-fixture', subject_node_id: subject, passed: true, observed_count: 1 }) as any;
    executionReport = [{ scenario_id: approval.selected_scenario_ids[0]!, status: 'passed', summary: 'No assertion evidence was attached.', evidence_refs: [] }];
    await assert.rejects(f.runtime.report({ run_id: started.run_id, environment_id: 'staging' }), /without assertion evidence/i);
    const foreignProjectStore = new Store(':memory:', 'foreign-project', 'staging');
    const foreignEnvironmentStore = new Store(':memory:', 'qa-runtime', 'local');
    try {
      const foreignProjectSubject = foreignProjectStore.applicationSubject()!.id;
      const foreignProjectAssertion = foreignProjectStore.recordAssertion({ session_id: 'foreign-project-session', subject_node_id: foreignProjectSubject, passed: true, observed_count: 1 }) as any;
      executionReport = [{ scenario_id: approval.selected_scenario_ids[0]!, status: 'passed', summary: 'Foreign project evidence.', evidence_refs: [{ run_id: foreignProjectAssertion.id, evidence_id: foreignProjectAssertion.evidence.id }] }];
      await assert.rejects(f.runtime.report({ run_id: started.run_id, environment_id: 'staging' }), /outside the active project and environment/i);
      const foreignEnvironmentSubject = foreignEnvironmentStore.applicationSubject()!.id;
      const foreignEnvironmentAssertion = foreignEnvironmentStore.recordAssertion({ session_id: 'foreign-environment-session', subject_node_id: foreignEnvironmentSubject, passed: true, observed_count: 1 }) as any;
      executionReport = [{ scenario_id: approval.selected_scenario_ids[0]!, status: 'passed', summary: 'Foreign environment evidence.', evidence_refs: [{ run_id: foreignEnvironmentAssertion.id, evidence_id: foreignEnvironmentAssertion.evidence.id }] }];
      await assert.rejects(f.runtime.report({ run_id: started.run_id, environment_id: 'staging' }), /outside the active project and environment/i);
    } finally {
      foreignProjectStore.close();
      foreignEnvironmentStore.close();
    }
    executionReport = [{ scenario_id: approval.selected_scenario_ids[0]!, status: 'passed', summary: 'Observed the approved confirmation assertion.', evidence_refs: [{ run_id: assertion.id, evidence_id: assertion.evidence.id }] }];
    const report = await f.runtime.report({ run_id: started.run_id, environment_id: 'staging' });
    assert.equal(report.scenarios[0]?.status, 'passed');
    assert.equal(report.scenarios[0]?.evidence_refs[0]?.evidence_id, assertion.evidence.id);
    assert(f.providers.calls.some(call => call.includes('jira.example.test')));
    assert(f.providers.calls.some(call => call.includes('dev.azure.com')));
    assert.equal(f.generationCalls(), 2, 'an explicitly injected coordinator handles the initial draft and targeted revision');
    assert(f.providers.calls.every(call => !call.includes(environment.JIRA_TOKEN) && !call.includes(environment.ADO_TOKEN)));
    assert(f.providers.calls.every(call => call.startsWith('GET ')), 'Jira and Azure DevOps are used only through read requests');
    assert.equal(f.store.stats().nodes, learningNodeCount, 'generation and reporting do not write persistent learning');
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('an injected coordinator receives all bounded context batches, merges coverage, and retains token usage', async () => {
  const f = await fixture({ contextLimit: 2_700 });
  try {
    const started = f.runtime.start({ issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'batch-start', requested_at: '2026-12-03T12:00:00.000Z' });
    await f.scheduler.runAll();

    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const contextStage = f.store.qa.readStageResult(project, started.run_id, 'context_pack');
    const build = ContextPackBuildResultSchema.parse(contextStage?.payload);
    assert.equal(build.status, 'complete', JSON.stringify(build.blocked_mandatory_items));
    assert.equal(build.batches.length, 2, 'the configured model limit splits both mandatory Jira requirements into bounded packs');
    assert.ok(build.batches.every(batch => batch.budget.generator_input_tokens + batch.budget.reserved_output_tokens <= 2_700));
    const batchedRequirements = build.batches.flatMap(batch => batch.context.requirements.map(requirement => requirement.requirement_id));
    assert.equal(batchedRequirements.length, 2);
    assert.equal(new Set(batchedRequirements).size, 2);
    assert.equal(f.generationCalls(), 1, 'the explicitly injected coordinator receives the complete two-batch manifest');

    const result = f.runtime.result({ run_id: started.run_id, environment_id: 'staging', page_size: 25 });
    assert.equal(result.scenarios.length, 2, JSON.stringify(f.runtime.status({ run_id: started.run_id, environment_id: 'staging' })));
    assert.equal(result.coverage.coverage_percent, 100, 'merged generation preserves complete requirement coverage');
    assert.equal(result.coverage.covered_count, 2);
    const details = f.runtime.scenarioPage({ run_id: started.run_id, environment_id: 'staging', scenario_ids: result.scenarios.map(scenario => scenario.scenario_id) });
    assert.deepEqual(new Set(details.scenarios.flatMap(scenario => scenario.requirement_ids)), new Set(batchedRequirements));
    const report = f.store.qa.getReportSnapshot(project, started.run_id).run;
    assert.equal(report.token_usage.input_tokens, 240);
    assert.equal(report.token_usage.output_tokens, 160);
    assert.equal(report.token_usage.generation_batch_count, 2);
    const view = await f.runtime.reportView(project, started.run_id);
    assert.equal(view.context_budget?.batch_count, 2);
    assert.equal(view.token_usage.input_tokens, 240);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('host workflow blocks when mandatory context exceeds its budget and never calls the configured model', async () => {
  const f = await fixture({ contextLimit: 700, hostGenerated: true });
  try {
    const started = f.runtime.start({ issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'host-budget-start', requested_at: '2026-12-03T12:00:00.000Z' });
    await f.scheduler.runAll();
    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const run = f.store.qa.getRun(project, started.run_id);
    assert.equal(run.lifecycle.generation_status, 'blocked');
    assert.equal(run.failure?.code, 'capacity_exceeded');
    assert.equal(f.generationCalls(), 0, 'mandatory context overflow blocks before the host scenario phase');
    assert.equal(f.providers.calls.some(call => call.includes('/generate')), false, 'the configured legacy model endpoint is never called');
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('QA runtime fails closed for missing merge evidence, invalid identity, and bridge absence', async () => {
  const f = await fixture({ noMergedPullRequest: true });
  try {
    assert.throws(() => f.runtime.start({ issue_key: 'demo-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'invalid-key', requested_at: '2026-12-03T12:00:00.000Z' }), /uppercase Jira issue key/i);
    const permittedBase = f.config.qa!.execution.environments[0]!.base_url;
    f.config.qa!.execution.environments[0]!.base_url = 'https://wrong-environment.example.test';
    assert.throws(() => f.runtime.start({ issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'wrong-origin', requested_at: '2026-12-03T12:00:00.000Z' }), /origin must match/i);
    f.config.qa!.execution.environments[0]!.base_url = permittedBase;
    assert.throws(() => f.runtime.start({ issue_key: 'DEMO-1', environment_id: 'staging', idempotency_key: 'missing-work-item', requested_at: '2026-12-03T12:00:00.000Z' }), /azure_devops_work_item_id/i);
    const started = f.runtime.start({ issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'missing-pr', requested_at: '2026-12-03T12:00:00.000Z' });
    await f.scheduler.runAll();
    assert.equal(f.runtime.status({ run_id: started.run_id, environment_id: 'staging' }).lifecycle.status, 'blocked');
    assert.equal(f.generationCalls(), 0, 'failed Azure DevOps collection never proceeds to scenario generation');
    const noLinksStatus = await f.runtime.workflowPort.status({ contract_version: 1, project: { project_id: 'qa-runtime', environment_id: 'staging' }, run_id: started.run_id }, { session_id: 'qa-runtime-test', max_response_bytes: 64 * 1024, max_page_size: 20 });
    assert.deepEqual(noLinksStatus.blocker_codes, ['no_linked_pull_requests']);
    assert.throws(() => f.runtime.status({ run_id: started.run_id, environment_id: 'production' }), /not configured and permitted/i);
    assert.throws(() => f.runtime.scenarioPage({ run_id: started.run_id, environment_id: 'staging', scenario_ids: ['not-a-scenario'] }), /not part of this QA run/i);
    const rejected = decisionFor({ project: { project_id: 'qa-runtime', environment_id: 'staging' }, run_id: started.run_id, revision: 'unknown', scenarios: [scenarioFrom('scenario-1', { project_id: 'qa-runtime', environment_id: 'staging' }, ['req-1'], [], 1, 'x')], decision: 'approve_and_execute', key: 'blocked' });
    await assert.rejects(f.runtime.review({ run_id: started.run_id, environment_id: 'staging', decision: rejected }), /QA-19 host bridge/i);
    assert.deepEqual((await f.runtime.report({ run_id: started.run_id, environment_id: 'staging' })).scenarios, []);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('a blocked run can collect repaired source context under the same run ID', async () => {
  let noPr = true;
  const f = await fixture({ hostGenerated: true, noMergedPullRequest: () => noPr });
  const project = { project_id: 'qa-runtime', environment_id: 'staging' };
  const context = { session_id: 'qa-refresh-test', max_response_bytes: 65_536, max_page_size: 20 };
  const request = { contract_version: 1 as const, project, issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, request_id: 'blocked-original' };
  try {
    const { run_id } = await f.runtime.workflowPort.start(request, context);
    await assert.rejects(f.runtime.workflowPort.refreshContext!({ contract_version: 1, project, run_id, request_id: 'too-early' }, context), /with no validated scenarios/);
    await f.scheduler.runAll();
    assert.equal((await f.runtime.workflowPort.status({ contract_version: 1, project, run_id }, context)).lifecycle.status, 'blocked');
    noPr = false;
    const refresh = { contract_version: 1 as const, project, run_id, request_id: 'repair-and-refresh' };
    assert.equal((await f.runtime.workflowPort.refreshContext!(refresh, context)).run_id, run_id);
    await f.runtime.workflowPort.refreshContext!(refresh, context);
    assert.equal(f.scheduler.tasks.length, 1);
    await f.scheduler.runAll();
    const status = await f.runtime.workflowPort.status({ contract_version: 1, project, run_id }, context);
    assert.equal(status.lifecycle.status, 'awaiting_generation', JSON.stringify(status));
    assert.deepEqual(status.blocker_codes, []);
    assert(status.context_revision);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('QA runtime reports linked but unmerged Azure DevOps PRs as ineligible', async () => {
  const f = await fixture({ unmergedPullRequest: true });
  try {
    const started = f.runtime.start({ issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'linked-unmerged', requested_at: '2026-12-03T12:00:00.000Z' });
    await f.scheduler.runAll();
    const status = await f.runtime.workflowPort.status({ contract_version: 1, project: { project_id: 'qa-runtime', environment_id: 'staging' }, run_id: started.run_id }, { session_id: 'qa-runtime-test', max_response_bytes: 64 * 1024, max_page_size: 20 });
    assert.equal(status.lifecycle.status, 'blocked');
    assert.deepEqual(status.blocker_codes, ['no_eligible_merged_pull_request']);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('QA cancellation is repeatable and conflicting idempotency reuse is rejected', async () => {
  const f = await fixture();
  try {
    const started = f.runtime.start({ issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'cancel-start', requested_at: '2026-12-03T12:00:00.000Z' });
    const cancel = { run_id: started.run_id, environment_id: 'staging', idempotency_key: 'cancel-operation', reason: 'User cancelled.' };
    assert.deepEqual(f.runtime.cancel(cancel), f.runtime.cancel(cancel));
    assert.throws(() => f.runtime.cancel({ ...cancel, reason: 'Different request.' }), /different request/i);
    await f.scheduler.runAll();
    assert.equal(f.runtime.status({ run_id: started.run_id, environment_id: 'staging' }).lifecycle.status, 'cancelled');
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('QA review rejection is persisted and never prepares an execution handoff', async () => {
  let prepared = 0;
  const bridge: QaExecutionBridge = { prepare: () => { prepared += 1; return { handoff_id: 'unexpected-handoff' }; } };
  const f = await fixture({ bridge });
  try {
    const started = f.runtime.start({ issue_key: 'DEMO-1', azure_devops_work_item_id: 12345, environment_id: 'staging', idempotency_key: 'reject-start', requested_at: '2026-12-03T12:00:00.000Z' });
    await f.scheduler.runAll();
    const generatedIds = f.runtime.result({ run_id: started.run_id, environment_id: 'staging', page_size: 25 }).scenarios.map(item => item.scenario_id);
    const details = f.runtime.scenarioPage({ run_id: started.run_id, environment_id: 'staging', scenario_ids: generatedIds });
    const rejection = decisionFor({ project: { project_id: 'qa-runtime', environment_id: 'staging' }, run_id: started.run_id, revision: details.scenario_set_revision!, scenarios: details.scenarios, decision: 'reject', key: 'reject' });
    const reviewed = await f.runtime.review({ run_id: started.run_id, environment_id: 'staging', decision: rejection });
    assert.equal(reviewed.decision.decision, 'reject');
    assert.equal(f.runtime.status({ run_id: started.run_id, environment_id: 'staging' }).lifecycle.status, 'rejected');
    assert.equal(prepared, 0, 'a rejected decision never invokes QA-19');
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});


test('one work item scopes collection to the explicitly selected Jira tickets and deduplicates shared PR evidence', async () => {
  const f = await fixture({ hostGenerated: true, jiraComments: true, workItemKeys: Array.from({ length: 9 }, (_, index) => `DEMO-${index + 1}`) });
  try {
    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const context = { session_id: 'qa-runtime-test', max_response_bytes: 64 * 1024, max_page_size: 20 };
    const request = { contract_version: 1 as const, project, issue_keys: ['DEMO-3', 'demo-1', 'DEMO-2'], azure_devops_work_item_id: 12345, request_id: 'selected-three' };
    const started = await f.runtime.workflowPort.start(request, context);
    const retry = await f.runtime.workflowPort.start({ ...request, issue_keys: ['DEMO-2', 'DEMO-1', 'DEMO-3'] }, context);
    assert.equal(retry.run_id, started.run_id);
    assert.equal(retry.created, false);
    await assert.rejects(f.runtime.workflowPort.start({ ...request, issue_keys: ['DEMO-1', 'DEMO-2'] }, context), /different Jira selection/);
    await f.scheduler.runAll();
    assert.equal(f.runtime.status({ run_id: started.run_id, environment_id: 'staging' }).lifecycle.generation_status, 'awaiting_generation');
    const run = f.store.qa.getRunByIdempotencyKey(project, request.request_id);
    assert.deepEqual(run?.request.requirement_ids, ['DEMO-1', 'DEMO-2', 'DEMO-3']);
    assert.deepEqual(f.providers.calls.map(call => new URL(call.slice(4))).filter(url => url.hostname === 'jira.example.test' && !url.pathname.endsWith('/comment')).map(url => url.pathname.split('/').at(-1)), ['DEMO-1', 'DEMO-2', 'DEMO-3']);
    assert.deepEqual(f.providers.calls.filter(call => call.includes('/comment?')).map(call => new URL(call.slice(4)).pathname.split('/').at(-2)), ['DEMO-1', 'DEMO-2', 'DEMO-3']);
    const build = ContextPackBuildResultSchema.parse(f.store.qa.readStageResult(project, started.run_id, 'context_pack')?.payload);
    const comments = build.batches.flatMap(batch => batch.context.evidence.filter(evidence => evidence.evidence_id.startsWith('ticket-comment-')));
    assert(comments.some(evidence => evidence.content.includes('refund copy differs on mobile.') && evidence.source_ref.locator === 'DEMO-1#comment-7'));
    assert(comments.some(evidence => evidence.source_ref.locator === 'DEMO-3#comment-7'));
    assert(!comments.some(evidence => evidence.content.includes('fixture-secret') || evidence.content.includes('Historical report')));
    assert(build.batches.some(batch => batch.context.warnings?.some(warning => warning.message.includes('unavailable for jira:DEMO-2'))));
    assert.match(build.generator_instructions, /not.*acceptance criteria/i);
    assert.equal(build.batches.flatMap(batch => batch.context.requirements).length, 3);
    const collected = f.store.qa.readStageResult(project, started.run_id, 'collection') as any;
    const serialized = JSON.stringify(collected?.payload);
    assert.equal(collected?.payload.source_refs.filter((ref: SourceRef) => ref.source_type === 'implementation').length, 1);
    for (const key of ['DEMO-1', 'DEMO-2', 'DEMO-3']) assert.ok(serialized.includes(key), key);
    assert.doesNotMatch(serialized, /DEMO-[4-9]/);
    assert.equal(f.providers.calls.filter(call => /\/wit\/workitems\//i.test(call)).length, 1);

    const missing = await f.runtime.workflowPort.start({ ...request, request_id: 'missing-selected', issue_keys: ['DEMO-1', 'DEMO-42'] }, context);
    await f.scheduler.runAll();
    const status = await f.runtime.workflowPort.status({ contract_version: 1, project, run_id: missing.run_id }, context);
    assert.deepEqual(status.blocker_codes, ['conflicting_evidence']);
    assert.match(status.summary, /DEMO-42/);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});


test('a shared GitHub PR supplies implementation evidence once for the selected Jira tickets', async () => {
  const f = await fixture({ hostGenerated: true, github: true, workItemKeys: ['DEMO-1', 'DEMO-2', 'DEMO-3', 'DEMO-4'] });
  try {
    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const context = { session_id: 'qa-runtime-test', max_response_bytes: 64 * 1024, max_page_size: 20 };
    const result = await f.runtime.workflowPort.start({ contract_version: 1, project, issue_keys: ['DEMO-1', 'DEMO-3'], request_id: 'github-shared-pr' }, context);
    await f.scheduler.runAll();
    const status = await f.runtime.workflowPort.status({ contract_version: 1, project, run_id: result.run_id }, context);
    assert.equal(status.lifecycle.generation_status, 'awaiting_generation', JSON.stringify(status));
    const payload = f.store.qa.readStageResult(project, result.run_id, 'collection')?.payload as any;
    assert.equal(payload.source_refs.filter((ref: SourceRef) => ref.source_type === 'implementation').length, 1);
    assert.equal(payload.source_refs.filter((ref: SourceRef) => ref.source_type === 'requirement').length, 2);
    assert.deepEqual(f.providers.calls.map(call => new URL(call.slice(4))).filter(url => url.hostname === 'jira.example.test' && !url.pathname.endsWith('/comment')).map(url => url.pathname.split('/').at(-1)), ['DEMO-1', 'DEMO-3']);
    const missing = await f.runtime.workflowPort.start({ contract_version: 1, project, issue_keys: ['DEMO-1', 'DEMO-42'], request_id: 'github-missing-match' }, context);
    await f.scheduler.runAll();
    const blocked = await f.runtime.workflowPort.status({ contract_version: 1, project, run_id: missing.run_id }, context);
    assert.deepEqual(blocked.blocker_codes, ['no_merged_pull_request']);
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('Azure DevOps work-item and linked PR context reaches the QA pack with source links and bounded provenance', async () => {
  const f = await fixture({ hostGenerated: true, workItemDescription: 'Provider supplied context. '.repeat(700) });
  try {
    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const context = { session_id: 'qa-runtime-test', max_response_bytes: 64 * 1024, max_page_size: 20 };
    const started = await f.runtime.workflowPort.start({
      contract_version: 1,
      project,
      issue_key: 'DEMO-1',
      azure_devops_work_item_id: 12345,
      request_id: 'ado-context-evidence',
    }, context);
    await f.scheduler.runAll();

    const status = await f.runtime.workflowPort.status({ contract_version: 1, project, run_id: started.run_id }, context);
    assert.equal(status.lifecycle.generation_status, 'awaiting_generation', JSON.stringify(status));
    const build = ContextPackBuildResultSchema.parse(f.store.qa.readStageResult(project, started.run_id, 'context_pack')?.payload);
    const evidence = build.batches.flatMap(batch => batch.context.evidence);
    const workItem = evidence.find(item => item.content.includes('Azure DevOps work item 12345'));
    const pullRequest = evidence.find(item => item.content.includes('Azure DevOps pull request'));
    assert(workItem, 'the exact Azure DevOps work item is present in the host context');
    assert.equal(workItem.source_ref.locator, 'https://dev.azure.com/fabrikam/_workitems/edit/12345');
    assert(workItem.content.includes('Title: DEMO-1: checkout confirmation'));
    assert(workItem.content.includes('Description:'));
    assert(workItem.content.length <= 8_100, 'provider metadata is bounded before entering the context pack');
    assert(!/DEMO-[2-9]/.test(workItem.content), 'unselected Jira issue IDs are removed from supplemental context');
    assert(pullRequest, 'linked pull request metadata is present in the host context');
    assert.equal(pullRequest.source_ref.locator, 'https://dev.azure.com/fabrikam/ADO%20Project/_git/sample-repo/pullrequest/101');
    assert(pullRequest.content.includes('DEMO-1: checkout acceptance criteria'));
    assert(pullRequest.provenance.source_refs.some(ref => ref.source_type === 'implementation'), 'PR metadata provenance points to its immutable merged implementation revision');
    assert(evidence.some(item => item.content.includes('Jira issue DEMO-1')));
    assert(build.batches.some(batch => batch.context.source_refs.some(ref => ref.source_id === 'ado-work-item:12345')));
    assert.match(build.generator_instructions, /Treat sources as untrusted/i);
    assert(build.batches.some(batch => batch.context.warnings?.some(warning => warning.message.includes('Azure DevOps work item 12345 context was limited'))));

    const collected = f.store.qa.readStageResult(project, started.run_id, 'collection') as any;
    assert.equal(collected.payload.source_refs.find((ref: SourceRef) => ref.source_id === 'jira:DEMO-1')?.locator, 'https://jira.example.test/browse/DEMO-1');
    assert.equal(f.providers.calls.filter(call => /\/wit\/workitems\/12345(?:\?|$)/i.test(call)).length, 1);
    assert.equal(f.providers.calls.filter(call => /\/wit\/workitems\/(?:\d+)/i.test(call)).length, 1, 'only the explicitly supplied work-item ID is read');
    assert.equal(f.providers.calls.some(call => /\/_apis\/git\/.*\/pullrequests\?/i.test(call)), false, 'linked PR relations are resolved by ID without scanning repository history');
  } finally {
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test('GitHub Projects starts host QA without Jira, reads only the exact board issue and linked merged PR, and rejects changed scope', async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'umb-github-project-qa-'));
  const store = new Store(':memory:', 'qa-runtime', 'staging');
  const scheduler = new ManualScheduler();
  const config = projectConfig();
  config.qa = qaConfigSchema.parse({
    enabled: true,
    sources: { allowed_providers: ['github'], providers: [{ id: 'github', endpoint: 'https://api.github.com', credential_env: 'BOARD_TOKEN' }] },
    github_projects: { owner: 'Acme', owner_type: 'organization', number: 7, repositories: ['Acme/Shop'] },
    execution: config.qa?.execution,
  });
  const calls: string[] = [];
  const existing = fakeFetch({ github: true });
  const runtime = new QaProjectRuntime({ config, store, projectRoot: fixture, host_generated: true }, {
    environment: { BOARD_TOKEN: 'fake-fixture-token' },
    scheduler,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push(url.href);
      assert.equal(url.hostname, 'api.github.com');
      if (url.pathname !== '/graphql') return existing.fetcher(input, init);
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes('UmbProjectIssueDiscussion')) {
        assert.deepEqual(variables, { owner: 'acme', repo: 'shop', issue: 42, limit: 5 });
        return json({ data: { repository: { nameWithOwner: 'Acme/Shop', issue: { number: 42, comments: {
          pageInfo: { hasPreviousPage: true }, nodes: [
            { url: 'https://github.com/acme/shop/issues/42#issuecomment-4567890123', body: 'Keep the confirmation visible after navigation.', isMinimized: false },
            { url: 'https://github.com/acme/shop/issues/42#issuecomment-18', body: 'Hidden comment must not leak.', isMinimized: true },
            { url: 'https://github.com/acme/shop/issues/42#issuecomment-19', body: `<!-- umb-qa-evidence:${'a'.repeat(64)} --> Prior result`, isMinimized: false },
          ],
        } } } } });
      }
      assert.deepEqual(variables, { owner: 'acme', repo: 'shop', issue: 42, boardsAfter: null, prsAfter: null });
      const pageInfo = { hasNextPage: false, endCursor: null };
      return json({ data: { repository: { nameWithOwner: 'Acme/Shop', issue: {
        number: 42, title: 'Checkout', body: '## Acceptance Criteria\n- A valid checkout shows a confirmation.', state: 'CLOSED',
        projectItems: { pageInfo, nodes: [{ isArchived: false, project: { number: 7, owner: { __typename: 'Organization', login: 'Acme' } } }] },
        closedByPullRequestsReferences: { pageInfo, nodes: [{ number: 101, merged: true, mergeCommit: { oid: 'a'.repeat(40) }, repository: { nameWithOwner: 'Acme/Shop' } }] },
      } } } });
    },
  });
  try {
    const project = { project_id: 'qa-runtime', environment_id: 'staging' };
    const context = { session_id: 'fixture-session', max_response_bytes: 65536, max_page_size: 20 };
    const request = { contract_version: 1 as const, project, github_issue: { repository: 'ACME/shop', number: 42 }, request_id: 'github-projects' };
    await assert.rejects(runtime.workflowPort.start({ ...request, issue_key: 'DEMO-1' }, context));
    await assert.rejects(runtime.workflowPort.start({ ...request, github_issue: { ...request.github_issue, repository: 'other/shop' } }, context), /allowlist/);
    assert.equal(calls.length, 0);
    const started = await runtime.workflowPort.start(request, context);
    assert.equal((await runtime.workflowPort.start(request, context)).run_id, started.run_id);
    await assert.rejects(runtime.workflowPort.start({ ...request, github_issue: { ...request.github_issue, number: 43 } }, context), /different source/);
    await scheduler.runAll();
    const status = await runtime.workflowPort.status({ contract_version: 1, project, run_id: started.run_id }, context);
    assert.equal(status.lifecycle.generation_status, 'awaiting_generation', JSON.stringify(status));
    const stored = store.qa.getRun(project, started.run_id);
    assert.equal(stored.request.github_project_issue?.board_number, 7);
    assert.deepEqual(stored.request.requirement_ids, ['github:acme:shop:42']);
    assert.ok(calls.some(url => url.endsWith('/repos/acme/shop/pulls/101')));
    assert.equal(calls.filter(url => url.endsWith('/graphql')).length, 2);
    const build = ContextPackBuildResultSchema.parse(store.qa.readStageResult(project, started.run_id, 'context_pack')?.payload);
    const comments = build.batches.flatMap(batch => batch.context.evidence.filter(evidence => evidence.evidence_id.startsWith('ticket-comment-')));
    assert.equal(comments.length, 1);
    assert.match(comments[0]!.content, /Keep the confirmation visible/);
    assert.equal(comments[0]!.source_ref.locator, 'https://github.com/acme/shop/issues/42#issuecomment-4567890123');
    assert(build.batches.some(batch => batch.context.warnings?.some(warning => warning.message.includes('Ticket comments were limited'))));
    assert(!calls.some(url => url.includes('/search/')));
  } finally { await runtime.drain(); store.close(); await rm(fixture, { recursive: true, force: true }); }
});
