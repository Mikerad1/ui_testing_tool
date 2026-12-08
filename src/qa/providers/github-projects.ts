import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { GitHubProjectsConfig } from '../../config/qa.js';
import { QA_TICKET_COMMENT_LIMIT, type TicketDiscussion } from '../ticket-comments.js';
import type { GithubProjectRunSource, SourceRef } from '../contracts/index.js';

// A fixed, read-only GraphQL query. Issue data is not used as query text or a URL.
const query = `query UmbProjectIssue($owner:String!, $repo:String!, $issue:Int!, $boardsAfter:String, $prsAfter:String) {
  repository(owner:$owner,name:$repo) {
    nameWithOwner
    issue(number:$issue) {
      number title body state
      projectItems(first:50,after:$boardsAfter,includeArchived:false) {
        pageInfo { hasNextPage endCursor }
        nodes { isArchived project { number owner { __typename ... on User { login } ... on Organization { login } } } }
      }
      closedByPullRequestsReferences(first:50,after:$prsAfter,includeClosedPrs:true) {
        pageInfo { hasNextPage endCursor }
        nodes { number merged mergeCommit { oid } repository { nameWithOwner } }
      }
    }
  }
}`;
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().max(1024).nullable() });
const associationSchema = z.object({
  isArchived: z.boolean(),
  project: z.object({ number: z.number().int(), owner: z.object({ __typename: z.string(), login: z.string().optional() }) }),
});
const prSchema = z.object({
  number: z.number().int().min(1).max(999_999_999),
  merged: z.boolean(),
  mergeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i) }).nullable(),
  repository: z.object({ nameWithOwner: z.string().max(180) }),
});
const issueSchema = z.object({
  number: z.number().int(), title: z.string().max(500), body: z.string().max(65_536), state: z.enum(['OPEN','CLOSED']),
  projectItems: z.object({ pageInfo, nodes: z.array(associationSchema).max(50) }),
  closedByPullRequestsReferences: z.object({ pageInfo, nodes: z.array(prSchema).max(50) }),
});
const envelope = z.object({
  errors: z.array(z.unknown()).optional(),
  data: z.object({ repository: z.object({ nameWithOwner: z.string(), issue: issueSchema.nullable() }).nullable() }).optional(),
});
const commentQuery = `query UmbProjectIssueDiscussion($owner:String!, $repo:String!, $issue:Int!, $limit:Int!) {
  repository(owner:$owner,name:$repo) {
    nameWithOwner
    issue(number:$issue) {
      number
      comments(last:$limit) {
        pageInfo { hasPreviousPage }
        nodes { url body isMinimized }
      }
    }
  }
}`;
const discussionEnvelope = z.object({
  errors: z.array(z.unknown()).optional(),
  data: z.object({ repository: z.object({
    nameWithOwner: z.string(),
    issue: z.object({
      number: z.number().int(),
      comments: z.object({
        pageInfo: z.object({ hasPreviousPage: z.boolean() }),
        nodes: z.array(z.object({
          url: z.string().max(2048),
          body: z.string(),
          isMinimized: z.boolean(),
        }).nullable()).max(QA_TICKET_COMMENT_LIMIT),
      }),
    }),
  }) }).optional(),
});

export class GitHubProjectsReadError extends Error {
  constructor(readonly code: 'missing_source' | 'provider_failure' | 'incomplete_evidence' | 'out_of_scope_pull_request', message: string) {
    super(message);
  }
}

export function githubProjectRequirementId(issue: Pick<GithubProjectRunSource,'repository'|'number'>): string {
  return `github:${issue.repository.toLowerCase().replace('/', ':')}:${issue.number}`;
}

export class GitHubProjectsReader {
  constructor(private readonly config: GitHubProjectsConfig, private readonly token?: string, private readonly fetcher = fetch) {}

  accepts(issue: Pick<GithubProjectRunSource, 'repository'>): boolean {
    return this.config.repositories.some(repo => repo.toLowerCase() === issue.repository.toLowerCase());
  }

  async read(source: GithubProjectRunSource, options: { includeComments?: boolean } = {}) {
    if (!this.accepts(source) || source.board_owner.toLowerCase() !== this.config.owner.toLowerCase()
      || source.board_number !== this.config.number || source.board_owner_type !== this.config.owner_type) {
      throw new GitHubProjectsReadError('missing_source', 'The stored board or issue repository is outside the configured GitHub Projects scope.');
    }
    if (!this.token || /[\r\n]/.test(this.token)) throw new GitHubProjectsReadError('provider_failure', 'Set the configured GitHub token environment variable with read access to Projects and the allowlisted repositories.');
    const [owner, repo] = source.repository.split('/');
    const expectedOwnerType = this.config.owner_type === 'organization' ? 'Organization' : 'User';
    let boardsAfter: string | null = null, prsAfter: string | null = null;
    let boardFound = false, boardsDone = false, prsDone = false;
    let issue: z.infer<typeof issueSchema> | undefined;
    const pullRequests: { pull_request_id: string; revision: string }[] = [];
    const cursors = new Set<string>();
    for (let page = 0; page < 5; page++) {
      let response: Response;
      try {
        response = await this.fetcher('https://api.github.com/graphql', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
          headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, variables: { owner, repo, issue: source.number, boardsAfter, prsAfter } }),
        });
      } catch { throw new GitHubProjectsReadError('provider_failure', 'Could not read GitHub Projects. Check connectivity and GitHub credentials.'); }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new GitHubProjectsReadError('provider_failure', `GitHub Projects returned HTTP ${response.status}. Check the configured token and board access.`);
      }
      const parsed = envelope.safeParse(await readJson(response));
      if (!parsed.success || parsed.data.errors?.length || !parsed.data.data) {
        throw new GitHubProjectsReadError('provider_failure', 'GitHub Projects did not return a complete response. Check board, issue and pull-request read permissions.');
      }
      const repository = parsed.data.data.repository;
      const current = repository?.issue;
      if (!current || repository.nameWithOwner.toLowerCase() !== source.repository.toLowerCase() || current.number !== source.number) {
        throw new GitHubProjectsReadError('missing_source', 'The exact GitHub issue was not found or is not accessible.');
      }
      if (issue && (issue.title !== current.title || issue.body !== current.body || issue.state !== current.state)) {
        throw new GitHubProjectsReadError('incomplete_evidence', 'The GitHub issue changed during discovery. Retry after its edits settle.');
      }
      issue = current;
      if (!boardsDone) {
        boardFound ||= current.projectItems.nodes.some(item => !item.isArchived && item.project.number === this.config.number
          && item.project.owner.__typename === expectedOwnerType && item.project.owner.login?.toLowerCase() === this.config.owner.toLowerCase());
        boardsDone = boardFound || !current.projectItems.pageInfo.hasNextPage;
        if (!boardsDone) boardsAfter = nextCursor('board', current.projectItems.pageInfo.endCursor, cursors);
        if (boardsDone && !boardFound) throw new GitHubProjectsReadError('missing_source', 'The GitHub issue is not on the configured project board or its card is archived.');
      }
      if (!prsDone) {
        for (const pr of current.closedByPullRequestsReferences.nodes) {
          if (!pr.merged) continue;
          if (!pr.mergeCommit) throw new GitHubProjectsReadError('incomplete_evidence', 'A linked merged pull request has no immutable merge revision.');
          if (!this.accepts({ repository: pr.repository.nameWithOwner })) throw new GitHubProjectsReadError('out_of_scope_pull_request', 'A linked merged pull request is outside the configured repository scope.');
          const id = `${pr.repository.nameWithOwner.toLowerCase()}#${pr.number}`;
          const known = pullRequests.find(item => item.pull_request_id === id);
          if (known && known.revision !== pr.mergeCommit.oid) throw new GitHubProjectsReadError('incomplete_evidence', 'GitHub returned inconsistent merge revisions.');
          if (!known) pullRequests.push({ pull_request_id: id, revision: pr.mergeCommit.oid });
          if (pullRequests.length > 10) throw new GitHubProjectsReadError('incomplete_evidence', 'More than 10 linked merged pull requests; the run cannot collect them all safely.');
        }
        prsDone = !current.closedByPullRequestsReferences.pageInfo.hasNextPage;
        if (!prsDone) prsAfter = nextCursor('pr', current.closedByPullRequestsReferences.pageInfo.endCursor, cursors);
      }
      if (boardsDone && prsDone) break;
    }
    if (!issue || !boardFound || !prsDone) throw new GitHubProjectsReadError('incomplete_evidence', 'GitHub Projects discovery reached its page limit.');
    const revision = 'sha256:' + createHash('sha256').update(JSON.stringify([issue.title, issue.body, issue.state])).digest('hex');
    const sourceRef: SourceRef = { source_id: githubProjectRequirementId(source), source_type: 'requirement', revision,
      locator: `https://github.com/${source.repository}/issues/${source.number}` };
    const discussion = options.includeComments && pullRequests.length && issue.body.trim()
      ? await this.readDiscussion(source, sourceRef)
      : undefined;
    return { sourceRef, body: issue.body, pullRequests, discussion };
  }

  private async readDiscussion(source: GithubProjectRunSource, sourceRef: SourceRef): Promise<TicketDiscussion> {
    const unavailable: TicketDiscussion = { source: sourceRef, comments: [], unavailable: true };
    const [owner, repo] = source.repository.split('/');
    try {
      const response = await this.fetcher('https://api.github.com/graphql', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: commentQuery, variables: { owner, repo, issue: source.number, limit: QA_TICKET_COMMENT_LIMIT } }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return unavailable;
      }
      const parsed = discussionEnvelope.safeParse(await readJson(response));
      if (!parsed.success || parsed.data.errors?.length) return unavailable;
      const repository = parsed.data.data?.repository;
      if (repository?.nameWithOwner.toLowerCase() !== source.repository.toLowerCase() || repository.issue.number !== source.number) return unavailable;
      const { pageInfo, nodes } = repository.issue.comments;
      let truncated = pageInfo.hasPreviousPage;
      const comments = [...nodes].reverse().flatMap(item => {
        if (item?.isMinimized) return [];
        const [issueUrl, fragment, extra] = item?.url.split('#') ?? [];
        const id = /^issuecomment-([1-9][0-9]{0,19})$/.exec(fragment ?? '')?.[1];
        if (!item || issueUrl?.toLowerCase() !== sourceRef.locator?.toLowerCase() || !id || extra !== undefined) {
          truncated = true;
          return [];
        }
        return [{ id, text: item.body, locator: `${sourceRef.locator}#issuecomment-${id}` }];
      });
      return { source: sourceRef, truncated, comments };
    } catch {
      return unavailable;
    }
  }
}

function nextCursor(key: string, value: string | null, seen: Set<string>): string {
  if (!value || seen.has(key+value)) throw new GitHubProjectsReadError('incomplete_evidence', 'GitHub returned invalid project pagination.');
  seen.add(key+value);
  return value;
}

async function readJson(response: Response): Promise<unknown> {
  const max = 600_000;
  const reader = response.body?.getReader();
  if (reader) try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0, text = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) return JSON.parse(text + decoder.decode());
      bytes += part.value.length;
      if (bytes > max) break;
      text += decoder.decode(part.value, { stream: true });
    }
  } catch { /* Report bounded, credential-free errors below. */ }
  finally { await reader.cancel().catch(() => {}); }
  throw new GitHubProjectsReadError('provider_failure', 'GitHub returned an invalid or oversized response.');
}
