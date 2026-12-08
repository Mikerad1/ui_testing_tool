import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { GitHubProjectsConfig } from '../config/qa.js';
import { GithubProjectIssueSchema, type QaProjectIdentity, SourceRefSchema } from './contracts/index.js';
import type { QaPersistence, QaReportRunSnapshot } from './persistence.js';
import { QaMcpError } from './mcp.js';
import { githubProjectRequirementId } from './providers/github-projects.js';

export const GitHubPublicationArguments = z.object({
  run_id: z.string().min(1).max(128),
  execution_id: z.string().min(1).max(128),
  github_issue: GithubProjectIssueSchema,
  mode: z.enum(['preview', 'publish', 'reconcile']).default('preview'),
  preview_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
type Request = z.infer<typeof GitHubPublicationArguments>;
type Data = Pick<QaPersistence, 'getReportSnapshot' | 'readStageResult' | 'getGitHubPublication' |
  'claimGitHubPublication' | 'completeGitHubPublication' | 'releaseRejectedGitHubPublication'>;
export type GitHubPublicationPreview = {
  issue_url: string;
  preview_sha256: string;
  markdown: string;
};

const MAX_COMMENT_BYTES = 24_000;
const MAX_READ_BYTES = 2_000_000;
const COMPLETE = new Set(['completed', 'partial', 'blocked', 'cancelled']);
const uuid = z.string().uuid();
const comment = z.object({ id: z.number().int().positive().safe(), body: z.string(), issue_url: z.string() });
const collection = z.object({ source_refs: z.array(SourceRefSchema).max(250) });
const safeIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

export class GitHubQaReportPublisher {
  constructor(private readonly options: {
    data: Data;
    board: GitHubProjectsConfig;
    token?: string;
    knownSecrets?: readonly string[];
    fetcher?: typeof fetch;
  }) {}

  async run(project: QaProjectIdentity, input: Request, approve: (preview: GitHubPublicationPreview) => Promise<boolean>, isActive: () => boolean, outputLimit: number) {
    const { data, board, token } = this.options;
    if ((input.mode === 'publish') !== Boolean(input.preview_sha256)) {
      throw new QaMcpError('invalid_request', 'Only publish requires the exact SHA-256 returned by preview.');
    }
    const { run_id, execution_id, github_issue } = input;
    const issue = { repository: github_issue.repository.toLowerCase(), number: github_issue.number };
    const issuePath = issue.repository + '/issues/' + issue.number;
    const issue_url = 'https://github.com/' + issuePath;
    const api = 'https://api.github.com/repos/' + issuePath;
    const scope = [project, run_id, execution_id] as const;
    const snapshot = data.getReportSnapshot(project, run_id);
    const source = snapshot.run.request.github_project_issue;
    const allowed = new Set(board.repositories.map(repo => repo.toLowerCase()));
    if (!source || source.repository.toLowerCase() !== issue.repository || source.number !== issue.number ||
      !allowed.has(issue.repository) || source.board_owner.toLowerCase() !== board.owner.toLowerCase() ||
      source.board_owner_type !== board.owner_type || source.board_number !== board.number ||
      snapshot.run.request.requirement_ids.length !== 1 || snapshot.run.request.requirement_ids[0] !== githubProjectRequirementId(source)) {
      throw new QaMcpError('invalid_request', 'Choose the exact GitHub issue and board saved in this QA run.');
    }
    const attempt = snapshot.execution_attempts.find(row => row.attempt_id === execution_id);
    if (!attempt?.finished_at || !COMPLETE.has(attempt.status) || attempt.scenario_set_revision !== snapshot.run.scenario_set_revision) {
      throw new QaMcpError('invalid_state', 'Choose a finished execution attempt for the current scenario revision of this run.');
    }
    const marker = '<!-- umb-qa-evidence:' + sha(JSON.stringify([project.project_id, project.environment_id, run_id, execution_id, issuePath])) + ' -->';
    const prior = data.getGitHubPublication(...scope);
    const receipt = (status: 'published' | 'already_published', id: number) => ({ status, issue_url, comment_url: issue_url + '#issuecomment-' + id });
    const unresolved = () => ({ status: 'ambiguous' as const, issue_url, message: 'A prior write may have succeeded. Reconcile by checking the exact issue; UMB will not resend it.' });
    if (prior?.comment_id) return receipt('already_published', prior.comment_id);
    if (input.mode === 'reconcile' && !prior) return { status: 'no_pending_publication' as const, issue_url };
    if (prior && input.mode !== 'reconcile') return unresolved();

    const livePreview = (current: QaReportRunSnapshot) => {
      const saved = collection.safeParse(data.readStageResult(project, run_id, 'collection')?.payload);
      const refs = saved.success ? saved.data.source_refs : [];
      const currentAttempt = current.execution_attempts.find(row => row.attempt_id === execution_id);
      if (!currentAttempt?.finished_at || !COMPLETE.has(currentAttempt.status) || currentAttempt.scenario_set_revision !== current.run.scenario_set_revision) {
        throw new QaMcpError('stale_revision', 'The QA scenario revision changed; preview again before publishing.');
      }
      const markdown = renderGitHubQaComment(current, currentAttempt, refs, allowed, marker, this.options.knownSecrets ?? []);
      const preview = { issue_url, preview_sha256: sha(markdown), markdown };
      const serialized = JSON.stringify({ status: 'preview', ...preview, write_available: Boolean(token) });
      // The MCP response carries both structured data and a JSON text representation.
      const payloadBytes = Buffer.byteLength(serialized) + Buffer.byteLength(JSON.stringify(serialized));
      if (Buffer.byteLength(markdown) > MAX_COMMENT_BYTES || payloadBytes + 1024 > outputLimit) {
        throw new QaMcpError('capacity_exceeded', 'The full GitHub comment preview exceeds the configured QA result size. A complete review is required before publishing.');
      }
      return preview;
    };
    const preview = input.mode === 'reconcile' ? undefined : livePreview(snapshot);
    if (input.mode === 'preview') return { status: 'preview' as const, ...preview!, write_available: Boolean(token) };
    if (!token) throw new QaMcpError('provider_unavailable', 'Set the separate GitHub Issues write credential for this UMB project.');
    if (preview && input.preview_sha256 !== preview.preview_sha256) throw new QaMcpError('stale_revision', 'The report changed; preview the exact comment again.');
    if (preview && (!await approve(preview) || !isActive())) throw new QaMcpError('unauthorized', 'Publishing requires explicit confirmation for this exact GitHub issue and comment.');

    // Prove GitHub still resolves to the exact repository issue; never follow transfers or redirects.
    const upstream = z.object({ number: z.number(), html_url: z.string() }).passthrough()
      .safeParse(await this.read(api));
    if (!upstream.success || upstream.data.number !== issue.number ||
      upstream.data.html_url.toLowerCase() !== issue_url || 'pull_request' in upstream.data) {
      throw new QaMcpError('provider_unavailable', 'GitHub did not verify the exact issue destination. Nothing was sent.');
    }
    const digest = prior?.body_sha256 ?? preview!.preview_sha256;
    const found = await this.findComment(api, marker, digest);
    if (found) {
      data.claimGitHubPublication(...scope, digest);
      data.completeGitHubPublication(...scope, digest, found);
      return receipt('already_published', found);
    }
    if (prior) return unresolved();
    if (!isActive()) throw new QaMcpError('unauthorized', 'The selected UMB project or session changed; preview again.');
    if (livePreview(data.getReportSnapshot(project, run_id)).preview_sha256 !== digest) {
      throw new QaMcpError('stale_revision', 'The reported evidence changed after confirmation; preview again.');
    }
    if (!data.claimGitHubPublication(...scope, digest)) {
      const concurrent = data.getGitHubPublication(...scope);
      return concurrent?.comment_id ? receipt('already_published', concurrent.comment_id) : unresolved();
    }
    let response: Response;
    try {
      response = await this.request(api + '/comments', preview!.markdown);
    } catch { return unresolved(); }
    if ([401, 403, 404, 410, 422, 429].includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      data.releaseRejectedGitHubPublication(...scope, digest);
      throw new QaMcpError('provider_unavailable', 'GitHub rejected the comment. Check repository access and the separate Issues write permission before retrying.');
    }
    if (response.status !== 201) {
      await response.body?.cancel().catch(() => undefined);
      return unresolved();
    }
    try {
      const posted = comment.safeParse(await boundedJson(response));
      if (!posted.success || posted.data.issue_url.toLowerCase() !== api || sha(posted.data.body) !== digest) return unresolved();
      data.completeGitHubPublication(...scope, digest, posted.data.id);
      return receipt('published', posted.data.id);
    } catch { return unresolved(); }
  }

  private async findComment(api: string, marker: string, digest: string): Promise<number | undefined> {
    for (let page = 1; page <= 20; page++) {
      const entries = z.array(comment).max(50).safeParse(await this.read(api + '/comments?per_page=50&page=' + page));
      if (!entries.success || entries.data.some(entry => entry.issue_url.toLowerCase() !== api)) {
        throw new QaMcpError('provider_unavailable', 'GitHub comment history could not be verified. Nothing was sent.');
      }
      for (const item of entries.data) {
        if (!item.body.endsWith(marker)) continue;
        if (sha(item.body) !== digest) throw new QaMcpError('conflict', 'A comment for this QA attempt already exists with different content. Nothing was sent.');
        return item.id;
      }
      if (entries.data.length < 50) return undefined;
    }
    throw new QaMcpError('capacity_exceeded', 'GitHub comment history exceeded the verification limit. Nothing was sent.');
  }

  private request(url: string, body?: string) {
    return (this.options.fetcher ?? fetch)(url, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
      headers: {
        accept: 'application/vnd.github+json', authorization: 'Bearer ' + this.options.token,
        'x-github-api-version': '2022-11-28', ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify({ body }) }),
    });
  }

  private async read(url: string): Promise<unknown> {
    try {
      const response = await this.request(url);
      if (response.status === 200) return await boundedJson(response);
      await response.body?.cancel().catch(() => undefined);
    } catch { /* Do not propagate provider bodies or request details. */ }
    throw new QaMcpError('provider_unavailable', 'Could not verify the exact issue or existing GitHub comments. Nothing was sent.');
  }
}

function renderGitHubQaComment(
  snapshot: QaReportRunSnapshot,
  attempt: QaReportRunSnapshot['execution_attempts'][number],
  refs: z.infer<typeof SourceRefSchema>[],
  allowed: ReadonlySet<string>,
  marker: string,
  secrets: readonly string[],
): string {
  // Only structured data: exclude scenario prose, assertion text, URLs from evidence,
  // exception messages, screenshots, session data and paths.
  const redact = (value: string) => secrets.some(secret => secret && value.includes(secret)) ? '[redacted]' : value;
  const label = (value: string) => safeIdentifier.test(value) ? redact(value) : '[redacted]';
  const code = (value: string) => String.fromCharCode(96) + label(value) + String.fromCharCode(96);
  const { run } = snapshot;
  const results = new Map(attempt.results.map(row => [row.scenario_id, row]));
  const selected = new Map(attempt.selected_scenario_revisions.map(row => [row.scenario_id, row]));
  const prs = new Set<string>();
  for (const ref of refs) {
    const match = ref.source_type === 'implementation' && ref.source_id.startsWith('github-pr:')
      ? /^https:\/\/github\.com\/([a-z0-9_-]+\/[a-z0-9._-]+)\/pull\/([1-9][0-9]*)$/i.exec(ref.locator ?? '') : null;
    if (!match || !allowed.has(match[1]!.toLowerCase()) || !/^[a-f0-9]{40}$/i.test(ref.revision)) continue;
    prs.add(redact('https://github.com/' + match[1]!.toLowerCase() + '/pull/' + match[2] + ' (tested merge ' + ref.revision.toLowerCase() + ')'));
  }
  let refsLeft = 12;
  const lines = run.scenarios.map((scenario, index) => {
    const reviewed = selected.get(scenario.scenario_id);
    const result = reviewed?.revision === scenario.revision && reviewed.content_hash.toLowerCase() === scenario.content_hash.toLowerCase() ? results.get(scenario.scenario_id) : undefined;
    const evidence = [...new Set((result?.evidence_refs ?? []).filter(ref =>
      ref.kind === 'evidence' && ref.project.project_id === run.project.project_id &&
      ref.project.environment_id === run.project.environment_id && uuid.safeParse(ref.reference_id).success).map(ref => ref.reference_id))];
    const visible = evidence.slice(0, Math.min(refsLeft, 3));
    refsLeft -= visible.length;
    const status = result?.outcome ?? 'not_run';
    return '- Scenario ' + (index + 1) + ': **' +
      ({ passed: 'Pass', failed: 'Fail', blocked: 'Blocked', not_run: 'Not run' })[status] + '**' +
      (evidence.length ? ' · ' + evidence.length + ' saved evidence reference(s)' : '') +
      (visible.length ? ' (' + visible.map(code).join(', ') + ')' : '');
  });
  return [
    '## UMB QA evidence',
    'Run: ' + code(run.run_id),
    'Attempt ' + attempt.attempt_number + ': ' + code(attempt.attempt_id) + ' (' + attempt.status + ')',
    'Tested environment: ' + code(run.project.environment_id),
    '', '### Linked pull requests', ...([...prs].sort().map(pr => '- ' + pr)),
    ...(prs.size ? [] : ['No publishable linked pull requests in the saved context.']),
    '', '### Scenario outcomes', ...lines,
    '', 'Evidence IDs refer to records kept in UMB. No files or screenshots are attached.', '', marker,
  ].join('\n');
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing GitHub response');
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0, text = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) return JSON.parse(text + decoder.decode());
      size += part.value.length;
      if (size > MAX_READ_BYTES) throw new Error('Oversized GitHub response');
      text += decoder.decode(part.value, { stream: true });
    }
  } finally { void reader.cancel().catch(() => undefined); }
}
