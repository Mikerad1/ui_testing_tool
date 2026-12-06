import { createHash } from 'node:crypto';
import { makeScenario } from './qa-mcp.js';

const MERGE_SHA = 'a'.repeat(40);
const SOURCE_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const SECOND_MERGE_SHA = 'd'.repeat(40);
const SECOND_SOURCE_SHA = 'e'.repeat(40);

export type QaCompositionFixtureState = { issueReads: string[]; adoReads: string[]; writes: number; generationCalls: number; xrayCalls: string[] };

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function issue(key: string): unknown {
  const isPrimary = key === 'DEMO-1';
  return {
    id: isPrimary ? '10001' : '10002',
    key,
    fields: {
      summary: isPrimary ? 'Checkout confirmation' : 'Parent checkout story',
      description: isPrimary ? null : 'Parent context for checkout confirmation.',
      customfield_10000: isPrimary ? 'A valid checkout displays its confirmation.' : null,
      customfield_10001: isPrimary ? { id: 'team-1', name: 'Checkout Team' } : null,
      issuetype: { id: '1', name: 'Story' },
      status: { id: '100', name: 'Done' },
      created: '2026-01-01T00:00:00.000+0000',
      updated: '2026-01-02T00:00:00.000+0000',
      resolutiondate: null,
      parent: isPrimary ? { id: '10002', key: 'DEMO-2', fields: { summary: 'Parent checkout story' } } : null,
      subtasks: [],
      issuelinks: [],
    },
  };
}

function generatedOutput(body: any, state: QaCompositionFixtureState): unknown {
  state.generationCalls += 1;
  const selected = Array.isArray(body.selected_scenarios) ? body.selected_scenarios : [];
  const requirements = Array.isArray(body.context?.requirements) ? body.context.requirements : [];
  const generationRevision = state.generationCalls;
  const scenarios = selected.length
    ? selected.map((prior: any) => {
      const scenario = structuredClone(prior);
      scenario.revision += 1;
      scenario.title = `${scenario.title} (revised)`;
      scenario.description = `${scenario.description} Incorporates reviewer feedback.`;
      scenario.content_hash = createHash('sha256').update(`${scenario.content_hash}:revision:${scenario.revision}`).digest('hex');
      scenario.steps = scenario.steps.map((step: any) => ({ ...step, step_id: `${step.step_id}-r${scenario.revision}` }));
      return scenario;
    })
    : requirements.map((requirement: any, index: number) => {
      const scenario = makeScenario(body.context.project, requirement.requirement_id, body.context.source_refs, index + 1);
      const scenarioId = `scenario-${createHash('sha256').update(requirement.requirement_id).digest('hex').slice(0, 12)}`;
      scenario.scenario_id = scenarioId;
      if (body.context.evidence.length > 0) scenario.evidence_ids = body.context.evidence.map((evidence: any) => evidence.evidence_id).slice(0, 100);
      scenario.title = `Verify ${requirement.title}`.slice(0, 300);
      scenario.content_hash = createHash('sha256').update(`${scenarioId}:${generationRevision}`).digest('hex');
      scenario.steps = scenario.steps.map((step, stepIndex) => ({ ...step, step_id: `${scenarioId}-step-${stepIndex + 1}` }));
      return scenario;
    });
  const requirementIds = body.request.requirement_ids as string[];
  const covered = new Set(scenarios.flatMap((scenario: any) => scenario.requirement_ids));
  const coveredRequirementIds = requirementIds.filter(id => covered.has(id));
  return {
    scenario_set_revision: `provider-set-${generationRevision}`,
    scenarios,
    coverage: {
      total_requirements: requirementIds.length,
      covered_requirement_ids: coveredRequirementIds,
      uncovered_requirement_ids: requirementIds.filter(id => !covered.has(id)),
      coverage_percent: requirementIds.length ? Math.round(coveredRequirementIds.length * 10_000 / requirementIds.length) / 100 : 0,
    },
    token_usage: { input_tokens: 120, output_tokens: 80 },
  };
}

export function qaCompositionProviderFetch(state: QaCompositionFixtureState): typeof fetch {
  const pullRequest = {
    pullRequestId: 71,
    title: 'DEMO-1: show completed checkout confirmation',
    description: 'Implements the exact Jira requirement DEMO-1.',
    sourceRefName: 'refs/heads/DEMO-1-confirmation',
    targetRefName: 'refs/heads/main',
    status: 'completed',
    mergeStatus: 'succeeded',
    lastMergeCommit: { commitId: MERGE_SHA },
    lastMergeSourceCommit: { commitId: SOURCE_SHA },
    lastMergeTargetCommit: { commitId: BASE_SHA },
    commits: [],
  };
  const secondPullRequest = {
    ...pullRequest,
    pullRequestId: 72,
    title: 'DEMO-1: add checkout confirmation regression coverage',
    description: 'Adds the exact Jira requirement DEMO-1 to another merged change.',
    sourceRefName: 'refs/heads/DEMO-1-confirmation-regression',
    lastMergeCommit: { commitId: SECOND_MERGE_SHA },
    lastMergeSourceCommit: { commitId: SECOND_SOURCE_SHA },
  };

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const pathname = decodeURIComponent(url.pathname);
    if (url.hostname === 'jira.example.atlassian.net') {
      if (pathname.endsWith('/rest/api/3/search/jql') && init?.method === 'POST') {
        state.xrayCalls.push('POST /rest/api/3/search/jql');
        return json({ issues: [] });
      }
      if (pathname.endsWith('/rest/api/3/field') && (init?.method ?? 'GET') === 'GET') {
        state.xrayCalls.push('GET /rest/api/3/field');
        return json([{ id: 'customfield_10001', name: 'Team' }, { id: 'customfield_10002', name: 'Sprint' }]);
      }
      if (/\/rest\/api\/3\/issue\/DEMO-1$/u.test(pathname) && url.searchParams.get('fields') === 'customfield_10001') {
        state.xrayCalls.push('GET /rest/api/3/issue/DEMO-1');
        return json({ fields: { customfield_10001: { id: 'team-1', name: 'Checkout Team' } } });
      }
      if (/\/rest\/api\/3\/issue\/XRAY-10$/u.test(pathname) && init?.method === 'PUT') {
        state.xrayCalls.push('PUT /rest/api/3/issue/XRAY-10');
        return new Response(null, { status: 204 });
      }
      if (pathname.endsWith('/rest/api/3/issueLink') && init?.method === 'POST') {
        state.xrayCalls.push('POST /rest/api/3/issueLink');
        return new Response(null, { status: 201 });
      }
      const issueMatch = pathname.match(/\/rest\/api\/3\/issue\/(DEMO-[12])$/u);
      if (issueMatch) {
        state.issueReads.push(issueMatch[1]!);
        return json(issue(issueMatch[1]!));
      }
      if (/\/rest\/api\/3\/issue\/DEMO-1\/comment$/u.test(pathname) && init?.method === 'POST') {
        state.writes += 1;
        return json({ id: 'fixture-comment-1' });
      }
      if (/\/rest\/api\/3\/issue\/DEMO-1\/comment$/u.test(pathname)) return json({ startAt: 0, total: 0, comments: [] });
      return json({ message: 'fixture Jira route not found' }, 404);
    }
    if (url.hostname === 'dev.azure.com') {
      state.adoReads.push(pathname);
      if (/\/_apis\/wit\/workitems\/12345$/u.test(pathname)) return json({
        id: 12345,
        fields: { 'System.Title': 'DEMO-1: checkout confirmation', 'System.Description': 'Implementation for DEMO-1.' },
        relations: [71, 72].map(id => ({ rel: 'ArtifactLink', attributes: { name: 'Pull Request' }, url: `vstfs:///Git/PullRequestId/project-guid/repo-guid/${id}` })),
      });
      if (/\/_apis\/git\/repositories\/repo-guid\/pullRequests\/(71|72)$/u.test(pathname)) {
        const pr = pathname.endsWith('/72') ? secondPullRequest : pullRequest;
        return json({ ...pr, repository: { id: 'repo-guid', name: 'checkout', project: { id: 'project-guid', name: 'Fixture Project' } }, workItemRefs: [{ id: 12345 }] });
      }
      if (/\/_apis\/git\/repositories\/checkout\/pullrequests\/(71|72)$/u.test(pathname)) return json(pathname.endsWith('/72') ? secondPullRequest : pullRequest);
      if (pathname.endsWith(`/commits/${MERGE_SHA}`)) return json({ commitId: MERGE_SHA });
      if (pathname.endsWith(`/commits/${SECOND_MERGE_SHA}`)) return json({ commitId: SECOND_MERGE_SHA });
      if (/\/pullrequests\/(71|72)\/iterations$/u.test(pathname)) return json({ value: [{ id: 1, commonRefCommit: { commitId: BASE_SHA } }] });
      if (pathname.endsWith('/pullrequests/71/iterations/1/changes')) return json({ changeEntries: [{ changeType: 'add', item: { path: '/src/checkout.ts' } }] });
      if (pathname.endsWith('/pullrequests/72/iterations/1/changes')) return json({ changeEntries: [{ changeType: 'edit', item: { path: '/src/confirmation.ts' } }] });
      if (pathname.endsWith('/items')) return json({ contentMetadata: { isBinary: false }, content: `if (checkoutValid) return 'Checkout complete';` });
      if (/\/pullrequests\/(71|72)\/threads$/u.test(pathname)) return json({ value: [] });
      return json({ message: 'fixture Azure DevOps route not found' }, 404);
    }
    if (url.hostname === 'xray.cloud.getxray.app') {
      state.xrayCalls.push(`${init?.method ?? 'GET'} ${pathname}`);
      if (pathname === '/api/v2/authenticate' && init?.method === 'POST') return json('fixture-xray-token');
      if (pathname === '/api/v2/graphql' && init?.method === 'POST') return json({ data: { createTest: { test: { issueId: '101', jira: { key: 'XRAY-10' } }, warnings: [] } } });
      return json({ message: 'fixture Xray route not found' }, 404);
    }
    if (url.pathname === '/generate' && ['127.0.0.1', 'localhost'].includes(url.hostname)) {
      return json(generatedOutput(JSON.parse(String(init?.body)), state));
    }
    throw new Error(`Unexpected fixture request origin: ${url.origin}`);
  }) as typeof fetch;
}
