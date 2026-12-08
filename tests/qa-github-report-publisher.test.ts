import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/memory/store.js';
import { GitHubQaReportPublisher, GitHubPublicationArguments } from '../src/qa/github-report-publisher.js';
import { githubProjectRequirementId } from '../src/qa/providers/github-projects.js';
import type { QaReportRunSnapshot } from '../src/qa/persistence.js';
import { qaContractFixtureContext } from './fixtures/qa-contracts.js';

const project = { project_id: 'test-publisher', environment_id: 'staging' };
const board = { owner: 'acme', owner_type: 'organization' as const, number: 7, repositories: ['acme/shop'] };
const issue = { repository: 'acme/shop', number: 42 };
const source = { ...issue, board_owner: board.owner, board_owner_type: board.owner_type, board_number: board.number };
const time = '2026-01-01T00:00:00.000Z';
const issueUrl = 'https://github.com/acme/shop/issues/42';
const api = 'https://api.github.com/repos/acme/shop/issues/42';

test('GitHub evidence publication is scope-bound and allows one claim across concurrent callers and restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'umb-github-publish-'));
  const db = path.join(dir, 'project.sqlite');
  let store = new Store(db, project.project_id, project.environment_id);
  try {
    const request = { contract_version: 1 as const, project, requirement_ids: [githubProjectRequirementId(source)],
      source_refs: [], github_project_issue: source, requested_by: 'umb-mcp', requested_at: time, idempotency_key: 'fixture' };
    const run = store.qa.startRun(request);
    const requestArgs = GitHubPublicationArguments.parse({ run_id: run.run_id, execution_id: randomUUID(), github_issue: issue });
    const first = structuredClone(qaContractFixtureContext.scenarios[0]!);
    const scenarios = [first, ...['failed', 'blocked', 'unselected'].map(scenario_id => ({ ...first, scenario_id }))];
    const evidenceId = randomUUID();
    const excludedId = randomUUID();
    const snapshot: QaReportRunSnapshot = {
      run: { ...store.qa.getRun(project, run.run_id), scenario_set_revision: 'latest-revision', scenarios },
      execution_attempts: [{
        attempt_id: requestArgs.execution_id, attempt_number: 1, scenario_set_revision: 'latest-revision',
        status: 'partial', started_at: time, finished_at: time,
        selected_scenario_revisions: scenarios.slice(0, 3).map(({ scenario_id, revision, content_hash }) => ({ scenario_id, revision, content_hash })),
        results: [
          { request_id: 'pass', scenario_id: first.scenario_id, outcome: 'passed', evidence_refs: [
            { kind: 'evidence', reference_id: evidenceId, project, revision: '/private/path.txt', validated_by: 'fixture', validated_at: time },
            { kind: 'assertion', reference_id: excludedId, project, revision: 'private-assertion-credential', validated_by: 'fixture', validated_at: time },
          ] },
          { request_id: 'fail', scenario_id: 'failed', outcome: 'failed', reason: 'secret in error message' },
          { request_id: 'block', scenario_id: 'blocked', outcome: 'blocked' },
        ],
      }],
    };
    let sent = 0;
    let allowed = true;
    const publisher = (token?: string, customBoard = board) => new GitHubQaReportPublisher({
      data: {
        getReportSnapshot: (identity, id) => {
          assert.deepEqual(identity, project);
          assert.equal(id, run.run_id);
          return snapshot;
        },
        readStageResult: () => null,
        getGitHubPublication: (...args) => store.qa.getGitHubPublication(...args),
        claimGitHubPublication: (...args) => store.qa.claimGitHubPublication(...args),
        releaseRejectedGitHubPublication: (...args) => store.qa.releaseRejectedGitHubPublication(...args),
        completeGitHubPublication: (...args) => store.qa.completeGitHubPublication(...args),
      },
      token,
      board: customBoard,
      knownSecrets: ['staging'],
      fetcher: async (input, init) => {
        assert(allowed, 'This mode must not use the network');
        if (String(input) === api) return Response.json({ number: 42, html_url: issueUrl });
        if (init?.method === 'GET') return Response.json([]);
        sent += 1;
        const body = JSON.parse(String(init?.body)).body;
        return Response.json({ id: 567, body, issue_url: api }, { status: 201 });
      },
    });
    const approve = async () => true, active = () => true;
    allowed = false;
    const preview = await publisher().run(project, requestArgs, approve, active, 65536);
    assert.equal(preview.status, 'preview');
    if (preview.status !== 'preview') assert.fail('Expected preview');
    assert.equal(preview.write_available, false);
    assert.match(preview.markdown, /\*\*Pass\*\*[\s\S]*\*\*Fail\*\*[\s\S]*\*\*Blocked\*\*[\s\S]*\*\*Not run\*\*/);
    assert(preview.markdown.includes(evidenceId));
    for (const prohibited of [excludedId, 'secret in error', 'private/path', 'staging', first.title]) {
      assert(!preview.markdown.includes(prohibited));
    }
    const write = { ...requestArgs, mode: 'publish' as const, preview_sha256: preview.preview_sha256 };
    await assert.rejects(publisher().run(project, write, approve, active, 65536), { code: 'provider_unavailable' });
    await assert.rejects(publisher('write-token', { ...board, number: 8 }).run(project, write, approve, active, 65536), { code: 'invalid_request' });
    await assert.rejects(publisher('write-token').run(project, write, approve, () => false, 65536), { code: 'unauthorized' });

    allowed = true;
    const results = await Promise.all([0, 1].map(() => publisher('write-token').run(project, write, approve, active, 65536)));
    assert(results.some(result => result.status === 'published'));
    assert.equal(sent, 1, 'an overlapping request cannot claim the same attempt twice');
    store.close();
    store = new Store(db, project.project_id, project.environment_id);
    allowed = false;
    const afterRestart = await publisher('write-token').run(project, write, approve, active, 65536);
    assert.deepEqual(afterRestart, { status: 'already_published', issue_url: issueUrl, comment_url: issueUrl + '#issuecomment-567' });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
