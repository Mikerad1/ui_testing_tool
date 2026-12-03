import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { z } from 'zod';
import type {
  QaFailure,
  QaPortResult,
  QaProjectIdentity,
  PullRequestPort,
  SourceRef,
} from '../contracts/index.js';

/** Structural view of QA-02's project_repository_mappings entry. */
export type GitHubProjectRepositoryMapping = {
  project_id: string;
  repositories: readonly {
    provider: 'github' | 'azure_devops';
    project_id: string;
    repository: string;
  }[];
};

export type GitHubRepository = { owner: string; name: string };
export type GitHubMatchSource = 'explicit_link' | 'title' | 'body' | 'head_branch' | 'commit_message';

export type GitHubProviderFailureCode =
  | 'invalid_request'
  | 'repository_not_configured'
  | 'not_found_or_inaccessible'
  | 'permission_denied'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'invalid_response'
  | 'unmerged'
  | 'stale_revision'
  | 'request_limit_exceeded';

export type GitHubProviderFailure = {
  code: GitHubProviderFailureCode;
  message: string;
  retryable: boolean;
  retry_after_ms?: number;
};

export type GitHubProviderResult<T> = { ok: true; value: T } | { ok: false; error: GitHubProviderFailure };

export type GitHubChangedFile = {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch_state: 'patch' | 'base_head' | 'binary' | 'missing' | 'truncated';
  patch?: string;
  base_content?: string;
  head_content?: string;
  omission_reason?: 'binary' | 'missing_at_revision' | 'file_too_large' | 'diff_limit' | 'content_unavailable';
};

export type GitHubPullRequestRecord = {
  pull_request_id: string;
  number: number;
  repository: GitHubRepository;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  merged_at: string | null;
  html_url: string;
  base_sha: string;
  head_sha: string;
  merge_sha: string | null;
  match_sources: GitHubMatchSource[];
  source_ref?: SourceRef;
  diff: {
    files: GitHubChangedFile[];
    complete: boolean;
    total_files?: number;
    reason?: 'file_limit' | 'character_limit' | 'request_limit' | 'provider_error';
  } | null;
};

export type GitHubDiscoveryResult = {
  issue_key: string;
  project: QaProjectIdentity;
  pull_requests: GitHubPullRequestRecord[];
  complete: boolean;
  ambiguous: boolean;
  incomplete_reasons: string[];
  errors: GitHubProviderFailure[];
};

export type GitHubProviderLimits = {
  max_pages: number;
  max_requests: number;
  max_candidates: number;
  max_files_per_pull_request: number;
  max_file_characters: number;
  max_diff_characters: number;
  max_response_bytes: number;
};

export type GitHubProviderOptions = {
  /** GitHub REST API root, for example https://api.github.com or a GHES /api/v3 root. */
  endpoint: string;
  /** Project-scoped, validated QA-02 repository mappings. */
  project_repository_mappings: readonly GitHubProjectRepositoryMapping[];
  project: QaProjectIdentity;
  /** Resolved on the server and never returned in provider results or errors. */
  token?: string;
  fetcher?: typeof fetch;
  timeout_ms?: number;
  limits?: Partial<GitHubProviderLimits>;
  now?: () => number;
};

export type GitHubDiscoverInput = {
  project: QaProjectIdentity;
  issue_key: string;
  explicit_pull_request_urls?: readonly string[];
};

export type GitHubPullRequestInput = {
  project: QaProjectIdentity;
  pull_request_id: string;
  revision?: string;
};

const DEFAULT_LIMITS: GitHubProviderLimits = {
  max_pages: 5,
  max_requests: 500,
  max_candidates: 500,
  max_files_per_pull_request: 100,
  max_file_characters: 20_000,
  max_diff_characters: 200_000,
  max_response_bytes: 5_000_000,
};

const shaSchema = z.string().regex(/^[a-f0-9]{40,64}$/i);
const pullRequestSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().max(10_000),
  body: z.string().max(100_000).nullable().optional(),
  state: z.enum(['open', 'closed']),
  merged_at: z.string().datetime({ offset: true }).nullable().optional(),
  merge_commit_sha: shaSchema.nullable().optional(),
  html_url: z.string().url(),
  base: z.object({ sha: shaSchema }).passthrough(),
  head: z.object({ sha: shaSchema, ref: z.string().max(1024) }).passthrough(),
}).passthrough();

const pullRequestFileSchema = z.object({
  filename: z.string().min(1).max(2048),
  previous_filename: z.string().min(1).max(2048).optional(),
  status: z.string().min(1).max(50),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  patch: z.string().optional(),
}).passthrough();

const searchIssuesSchema = z.object({
  total_count: z.number().int().min(0),
  items: z.array(z.object({
    number: z.number().int().positive(),
    title: z.string(),
    body: z.string().nullable().optional(),
    pull_request: z.object({ url: z.string().url() }).optional(),
  }).passthrough()),
}).passthrough();

const searchCommitsSchema = z.object({
  total_count: z.number().int().min(0),
  items: z.array(z.object({
    sha: shaSchema,
    commit: z.object({ message: z.string() }).passthrough(),
  }).passthrough()),
}).passthrough();

const commitPullsSchema = z.array(pullRequestSchema);
const contentsSchema = z.object({
  type: z.string(),
  encoding: z.string(),
  content: z.string(),
  size: z.number().int().min(0),
}).passthrough();

type RepoConfig = { project_id: string; owner: string; name: string };
type Candidate = { repository: RepoConfig; number: number; sources: Set<GitHubMatchSource> };
type Operation = { requests: number; errors: GitHubProviderFailure[]; incomplete: Set<string> };
type ApiSuccess = { data: unknown; headers: Headers };
type ImmutableFileContent =
  | { kind: 'text'; content: string }
  | { kind: 'binary' | 'missing' | 'too_large' };

const issueKeyPattern = /^([a-z][a-z0-9_]{0,254})-(\d+)$/i;
const pullRequestIdPattern = /^([^/\s#]+)\/([^/\s#]+)#([1-9]\d{0,8})$/;
const safeExternalId = (value: string): boolean => value.length > 0
  && value.length <= 200
  && value === value.trim()
  && !/[\\\u0000-\u001f\u007f]/.test(value)
  && !value.split('/').some(part => part === '.' || part === '..');
const safeGitPath = (value: string): boolean => value.length > 0
  && value.length <= 2048
  && !value.startsWith('/')
  && !value.split('/').some(part => part === '' || part === '.' || part === '..');

function resultOk<T>(value: T): GitHubProviderResult<T> { return { ok: true, value }; }
function resultError<T = never>(code: GitHubProviderFailureCode, message: string, retryable = false, retry_after_ms?: number): GitHubProviderResult<T> {
  return { ok: false, error: { code, message, retryable, ...(retry_after_ms === undefined ? {} : { retry_after_ms }) } };
}

function sameProject(a: QaProjectIdentity, b: QaProjectIdentity): boolean {
  return a.project_id === b.project_id && a.environment_id === b.environment_id;
}

function exactIssueKeyMatch(text: string, issueKey: string): boolean {
  const escaped = issueKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Z0-9_-])${escaped}(?![A-Z0-9])`, 'i').test(text);
}

function parseRetryAfter(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  if (headers.get('x-ratelimit-remaining') === '0') {
    const resetAt = Number(headers.get('x-ratelimit-reset'));
    if (Number.isFinite(resetAt) && resetAt > 0) return Math.max(0, resetAt * 1000 - now);
  }
  return undefined;
}

function mapFailureToQa(error: GitHubProviderFailure): QaFailure {
  const map: Record<GitHubProviderFailureCode, QaFailure['code']> = {
    invalid_request: 'invalid_request',
    repository_not_configured: 'invalid_request',
    not_found_or_inaccessible: 'not_found',
    permission_denied: 'provider_unavailable',
    rate_limited: 'provider_unavailable',
    provider_unavailable: 'provider_unavailable',
    invalid_response: 'internal_error',
    unmerged: 'conflict',
    stale_revision: 'stale_revision',
    request_limit_exceeded: 'capacity_exceeded',
  };
  return {
    code: map[error.code],
    message: error.message.slice(0, 1000),
    retryable: error.retryable,
    provider: 'pull_request',
    ...(error.retry_after_ms === undefined ? {} : { retry_after_ms: Math.min(300_000, error.retry_after_ms) }),
  };
}

function bounded(value: string, max: number): string { return value.length <= max ? value : value.slice(0, max); }

export class GitHubPullRequestProvider implements PullRequestPort {
  private readonly endpoint: URL;
  private readonly token: string | undefined;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly limits: GitHubProviderLimits;
  private readonly now: () => number;
  private readonly project: QaProjectIdentity;
  private readonly mappings: readonly GitHubProjectRepositoryMapping[];

  constructor(options: GitHubProviderOptions) {
    let endpoint: URL;
    try { endpoint = new URL(options.endpoint); } catch { throw new Error('Invalid GitHub API endpoint'); }
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error('GitHub API endpoint must use HTTPS and cannot contain credentials, query, or fragment');
    }
    if (!Array.isArray(options.project_repository_mappings) || options.project_repository_mappings.length === 0) {
      throw new Error('At least one configured project repository mapping is required');
    }
    if (options.token !== undefined && (options.token.length === 0 || /[\r\n]/.test(options.token))) {
      throw new Error('Invalid GitHub credential');
    }
    this.endpoint = endpoint;
    this.token = options.token;
    this.fetcher = options.fetcher ?? globalThis.fetch;
    this.timeoutMs = options.timeout_ms ?? 10_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 120_000) throw new Error('Invalid GitHub request timeout');
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    const hardLimits: Record<keyof GitHubProviderLimits, number> = {
      max_pages: 5,
      max_requests: 500,
      max_candidates: 500,
      max_files_per_pull_request: 100,
      max_file_characters: 20_000,
      max_diff_characters: 200_000,
      max_response_bytes: 5_000_000,
    };
    for (const [name, value] of Object.entries(this.limits)) {
      if (!Number.isInteger(value) || value < 1 || value > hardLimits[name as keyof GitHubProviderLimits]!) {
        throw new Error(`Invalid GitHub provider limit: ${name}`);
      }
    }
    this.now = options.now ?? Date.now;
    this.project = { ...options.project };
    this.mappings = options.project_repository_mappings.map(mapping => ({
      project_id: mapping.project_id,
      repositories: mapping.repositories.map((repo: GitHubProjectRepositoryMapping['repositories'][number]) => ({ ...repo })),
    }));
    this.validateMappings();
  }

  /** Discover all configured-repository PRs associated with an exact Jira key or an explicit PR URL. */
  async discoverForIssue(input: GitHubDiscoverInput): Promise<GitHubProviderResult<GitHubDiscoveryResult>> {
    const identity = this.validateProject(input.project);
    if (!identity.ok) return identity;
    const issueKey = input.issue_key.trim();
    const keyMatch = issueKey.match(issueKeyPattern);
    if (!keyMatch) return resultError('invalid_request', 'Issue key must have Jira KEY-123 form');
    const jiraProjectKey = keyMatch[1]!.toUpperCase();
    const configured = this.repositoriesForJiraProject(jiraProjectKey);
    if (configured.length === 0) return resultError('repository_not_configured', 'No GitHub repository is configured for this Jira project');

    const operation: Operation = { requests: 0, errors: [], incomplete: new Set() };
    const candidates = new Map<string, Candidate>();
    const add = (repository: RepoConfig, number: number, source: GitHubMatchSource): void => {
      const key = `${repository.owner.toLowerCase()}/${repository.name.toLowerCase()}#${number}`;
      const existing = candidates.get(key);
      if (existing) { existing.sources.add(source); return; }
      if (candidates.size >= this.limits.max_candidates) {
        operation.incomplete.add('candidate_limit');
        return;
      }
      candidates.set(key, { repository, number, sources: new Set([source]) });
    };

    for (const explicitUrl of input.explicit_pull_request_urls ?? []) {
      const explicit = this.parseExplicitPullRequestUrl(explicitUrl, configured);
      if (!explicit.ok) return explicit;
      add(explicit.value.repository, explicit.value.number, 'explicit_link');
    }

    for (const repository of configured) {
      await this.discoverBySearch(repository, issueKey, operation, add);
      if (this.shouldStop(operation)) break;
      await this.discoverByBranch(repository, issueKey, operation, add);
      if (this.shouldStop(operation)) break;
      await this.discoverByCommit(repository, issueKey, operation, add);
      if (this.shouldStop(operation)) break;
    }

    const pullRequests: GitHubPullRequestRecord[] = [];
    for (const candidate of candidates.values()) {
      if (operation.requests >= this.limits.max_requests) {
        operation.incomplete.add('request_limit');
        break;
      }
      const record = await this.fetchRecord(candidate, operation);
      if (!record.ok) {
        operation.errors.push(record.error);
        operation.incomplete.add(`pull_request_${record.error.code}`);
        if (record.error.code === 'rate_limited' || record.error.code === 'request_limit_exceeded') break;
        continue;
      }
      pullRequests.push(record.value);
      if (operation.requests >= this.limits.max_requests) {
        operation.incomplete.add('request_limit');
        break;
      }
    }

    return resultOk({
      issue_key: issueKey.toUpperCase(),
      project: input.project,
      pull_requests: pullRequests,
      complete: operation.incomplete.size === 0,
      ambiguous: pullRequests.length > 1,
      incomplete_reasons: [...operation.incomplete].sort(),
      errors: operation.errors,
    });
  }

  /** Retrieve one allowlisted merged PR and its bounded changed-file evidence. */
  async getPullRequestEvidence(input: GitHubPullRequestInput): Promise<GitHubProviderResult<GitHubPullRequestRecord>> {
    const identity = this.validateProject(input.project);
    if (!identity.ok) return identity;
    const parsed = this.parsePullRequestId(input.pull_request_id);
    if (!parsed.ok) return parsed;
    if (!this.isConfiguredRepository(parsed.value.repository.owner, parsed.value.repository.name)) {
      return resultError('repository_not_configured', 'Pull request repository is not configured');
    }
    const candidate: Candidate = { ...parsed.value, sources: new Set() };
    const operation: Operation = { requests: 0, errors: [], incomplete: new Set() };
    const record = await this.fetchRecord(candidate, operation, input.revision);
    if (!record.ok) return record;
    if (!record.value.merged_at || !record.value.merge_sha) return resultError('unmerged', 'Pull request is closed or has no verified merge revision');
    return resultOk(record.value);
  }

  /** QA-01 shared port implementation; pull_request_id is owner/repository#number. */
  async getSourceRefs(input: { project: QaProjectIdentity; pull_request_id: string; revision?: string }): Promise<QaPortResult<SourceRef[]>> {
    const identity = this.validateProject(input.project);
    if (!identity.ok) return { ok: false, error: mapFailureToQa(identity.error) };
    const parsed = this.parsePullRequestId(input.pull_request_id);
    if (!parsed.ok) return { ok: false, error: mapFailureToQa(parsed.error) };
    if (!this.isConfiguredRepository(parsed.value.repository.owner, parsed.value.repository.name)) {
      return { ok: false, error: mapFailureToQa({ code: 'repository_not_configured', message: 'Pull request repository is not configured', retryable: false }) };
    }
    const candidate: Candidate = { ...parsed.value, sources: new Set() };
    const operation: Operation = { requests: 0, errors: [], incomplete: new Set() };
    const result = await this.fetchRecord(candidate, operation, input.revision, false);
    if (!result.ok) return { ok: false, error: mapFailureToQa(result.error) };
    if (!result.value.source_ref) {
      return { ok: false, error: mapFailureToQa({ code: 'unmerged', message: 'Pull request is not verified as merged', retryable: false }) };
    }
    const sourceRef = result.value.source_ref;
    return { ok: true, value: [sourceRef] };
  }

  private validateMappings(): void {
    for (const mapping of this.mappings) {
      if (!safeExternalId(mapping.project_id) || !Array.isArray(mapping.repositories)) throw new Error('Invalid GitHub repository mapping');
      for (const repo of mapping.repositories) {
        if (repo.provider !== 'github') continue;
        if (!safeExternalId(repo.project_id) || !safeExternalId(repo.repository) || repo.project_id.includes('/') || repo.repository.includes('/')) {
          throw new Error('Invalid configured GitHub repository identifier');
        }
      }
    }
  }

  private validateProject(project: QaProjectIdentity): GitHubProviderResult<null> {
    if (!sameProject(project, this.project)) return resultError('invalid_request', 'GitHub provider is scoped to a different project or environment');
    return resultOk(null);
  }

  private repositoriesForJiraProject(jiraProjectKey: string): RepoConfig[] {
    const output: RepoConfig[] = [];
    const seen = new Set<string>();
    for (const mapping of this.mappings) {
      if (mapping.project_id.toUpperCase() !== jiraProjectKey) continue;
      for (const repo of mapping.repositories) {
        if (repo.provider !== 'github') continue;
        const key = `${repo.project_id.toLowerCase()}/${repo.repository.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        output.push({ project_id: mapping.project_id, owner: repo.project_id, name: repo.repository });
      }
    }
    return output;
  }

  private isConfiguredRepository(owner: string, name: string): boolean {
    return this.mappings.some(mapping => mapping.repositories.some(repo => repo.provider === 'github'
      && repo.project_id.toLowerCase() === owner.toLowerCase()
      && repo.repository.toLowerCase() === name.toLowerCase()));
  }

  private parsePullRequestId(input: string): GitHubProviderResult<{ repository: RepoConfig; number: number }> {
    const match = input.match(pullRequestIdPattern);
    if (!match) return resultError('invalid_request', 'Pull request ID must have owner/repository#number form');
    return resultOk({ repository: { project_id: '', owner: match[1]!, name: match[2]! }, number: Number(match[3]) });
  }

  private parseExplicitPullRequestUrl(input: string, allowed: readonly RepoConfig[]): GitHubProviderResult<{ repository: RepoConfig; number: number }> {
    let url: URL;
    try { url = new URL(input); } catch { return resultError('invalid_request', 'Explicit pull request link is not a valid URL'); }
    const apiPrefix = this.endpoint.pathname.replace(/\/+$/, '');
    const expectedHost = this.endpoint.hostname === 'api.github.com' ? 'github.com' : this.endpoint.hostname;
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || (url.hostname !== expectedHost && url.hostname !== this.endpoint.hostname)) {
      return resultError('invalid_request', 'Explicit pull request link is outside the configured GitHub host');
    }
    let match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:pull|pulls)\/([1-9]\d{0,8})\/?$/i);
    if (!match && url.hostname === this.endpoint.hostname) {
      const apiPath = apiPrefix && url.pathname.startsWith(`${apiPrefix}/`) ? url.pathname.slice(apiPrefix.length) : url.pathname;
      match = apiPath.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/([1-9]\d{0,8})\/?$/i);
    }
    if (!match) return resultError('invalid_request', 'Explicit link must identify one GitHub pull request');
    let owner: string;
    let name: string;
    try {
      owner = decodeURIComponent(match[1]!);
      name = decodeURIComponent(match[2]!.replace(/\.git$/i, ''));
    } catch {
      return resultError('invalid_request', 'Explicit pull request link contains an invalid repository path');
    }
    const repository = allowed.find(repo => repo.owner.toLowerCase() === owner.toLowerCase() && repo.name.toLowerCase() === name.toLowerCase());
    if (!repository) return resultError('repository_not_configured', 'Explicit pull request repository is not configured for this Jira project');
    return resultOk({ repository, number: Number(match[3]) });
  }

  private async discoverBySearch(repository: RepoConfig, issueKey: string, operation: Operation, add: (repository: RepoConfig, number: number, source: GitHubMatchSource) => void): Promise<void> {
    for (let page = 1; page <= this.limits.max_pages; page += 1) {
      const query = `repo:${repository.owner}/${repository.name} is:pr "${issueKey}" in:title,body`;
      const url = this.apiUrl(['search', 'issues'], { q: query, per_page: '100', page: String(page) });
      const response = await this.requestJson(url, operation);
      if (!response.ok) { operation.errors.push(response.error); operation.incomplete.add(`title_body_search_${response.error.code}`); return; }
      const parsed = searchIssuesSchema.safeParse(response.value.data);
      if (!parsed.success) { operation.errors.push({ code: 'invalid_response', message: 'GitHub returned an invalid pull request search response', retryable: false }); operation.incomplete.add('invalid_response'); return; }
      for (const item of parsed.data.items) {
        if (!item.pull_request) continue;
        if (exactIssueKeyMatch(item.title, issueKey)) add(repository, item.number, 'title');
        if (item.body && exactIssueKeyMatch(item.body, issueKey)) add(repository, item.number, 'body');
      }
      const more = parsed.data.total_count > page * 100;
      if (!more) return;
      if (page === this.limits.max_pages) { operation.incomplete.add('title_body_search_page_limit'); return; }
    }
  }

  private async discoverByBranch(repository: RepoConfig, issueKey: string, operation: Operation, add: (repository: RepoConfig, number: number, source: GitHubMatchSource) => void): Promise<void> {
    for (let page = 1; page <= this.limits.max_pages; page += 1) {
      const url = this.apiUrl(['repos', repository.owner, repository.name, 'pulls'], { state: 'all', sort: 'updated', direction: 'desc', per_page: '100', page: String(page) });
      const response = await this.requestJson(url, operation);
      if (!response.ok) { operation.errors.push(response.error); operation.incomplete.add(`branch_search_${response.error.code}`); return; }
      const parsed = z.array(pullRequestSchema).safeParse(response.value.data);
      if (!parsed.success) { operation.errors.push({ code: 'invalid_response', message: 'GitHub returned an invalid pull request list', retryable: false }); operation.incomplete.add('invalid_response'); return; }
      for (const pull of parsed.data) {
        if (exactIssueKeyMatch(pull.head.ref, issueKey)) add(repository, pull.number, 'head_branch');
        if (exactIssueKeyMatch(pull.title, issueKey)) add(repository, pull.number, 'title');
        if (pull.body && exactIssueKeyMatch(pull.body, issueKey)) add(repository, pull.number, 'body');
      }
      const more = this.hasNextPage(response.value.headers) || parsed.data.length === 100;
      if (!more) return;
      if (page === this.limits.max_pages) { operation.incomplete.add('branch_search_page_limit'); return; }
    }
  }

  private async discoverByCommit(repository: RepoConfig, issueKey: string, operation: Operation, add: (repository: RepoConfig, number: number, source: GitHubMatchSource) => void): Promise<void> {
    for (let page = 1; page <= this.limits.max_pages; page += 1) {
      const query = `repo:${repository.owner}/${repository.name} ${issueKey}`;
      const url = this.apiUrl(['search', 'commits'], { q: query, per_page: '100', page: String(page) });
      const response = await this.requestJson(url, operation);
      if (!response.ok) { operation.errors.push(response.error); operation.incomplete.add(`commit_search_${response.error.code}`); return; }
      const parsed = searchCommitsSchema.safeParse(response.value.data);
      if (!parsed.success) { operation.errors.push({ code: 'invalid_response', message: 'GitHub returned an invalid commit search response', retryable: false }); operation.incomplete.add('invalid_response'); return; }
      for (const commit of parsed.data.items) {
        if (!exactIssueKeyMatch(commit.commit.message, issueKey)) continue;
        const pullsUrl = this.apiUrl(['repos', repository.owner, repository.name, 'commits', commit.sha, 'pulls'], { per_page: '100' });
        const pullsResponse = await this.requestJson(pullsUrl, operation);
        if (!pullsResponse.ok) {
          operation.errors.push(pullsResponse.error);
          operation.incomplete.add(`commit_association_${pullsResponse.error.code}`);
          if (this.shouldStop(operation)) return;
          continue;
        }
        const pulls = commitPullsSchema.safeParse(pullsResponse.value.data);
        if (!pulls.success) { operation.errors.push({ code: 'invalid_response', message: 'GitHub returned an invalid commit pull request response', retryable: false }); operation.incomplete.add('invalid_response'); continue; }
        for (const pull of pulls.data) add(repository, pull.number, 'commit_message');
      }
      const more = parsed.data.total_count > page * 100;
      if (!more) return;
      if (page === this.limits.max_pages) { operation.incomplete.add('commit_search_page_limit'); return; }
    }
  }

  private async fetchRecord(candidate: Candidate, operation: Operation, expectedRevision?: string, includeDiff = true): Promise<GitHubProviderResult<GitHubPullRequestRecord>> {
    const url = this.apiUrl(['repos', candidate.repository.owner, candidate.repository.name, 'pulls', String(candidate.number)]);
    const response = await this.requestJson(url, operation);
    if (!response.ok) return response;
    const parsed = pullRequestSchema.safeParse(response.value.data);
    if (!parsed.success) {
      const fields = parsed.error.issues.map(issue => issue.path.join('.') || '$').join(', ');
      return resultError('invalid_response', `GitHub returned invalid pull request metadata (${fields})`);
    }
    if (parsed.data.number !== candidate.number) return resultError('invalid_response', 'GitHub returned a different pull request number');
    const pull = parsed.data;
    const html = this.validateHtmlUrl(pull.html_url, candidate.repository, pull.number);
    if (!html.ok) return html;
    const mergedAt = pull.merged_at ?? null;
    const mergeSha = pull.merge_commit_sha ?? null;
    if (mergedAt && !mergeSha) return resultError('invalid_response', 'Merged pull request has no merge revision');
    if (expectedRevision && mergeSha && mergeSha.toLowerCase() !== expectedRevision.toLowerCase()) {
      return resultError('stale_revision', 'Pull request merge revision does not match the requested revision');
    }
    const sourceRef = mergedAt && mergeSha ? this.sourceRef(candidate.repository, pull.number, mergeSha, html.value) : undefined;
    let diff: GitHubPullRequestRecord['diff'] = null;
    if (mergedAt && mergeSha && includeDiff) {
      const diffResult = await this.fetchDiff(candidate.repository, pull, operation);
      if (diffResult.ok) {
        diff = diffResult.value;
        if (!diff.complete) operation.incomplete.add(`diff_${diff.reason ?? 'incomplete'}`);
      }
      else {
        operation.errors.push(diffResult.error);
        operation.incomplete.add(`diff_${diffResult.error.code}`);
        diff = { files: [], complete: false, reason: diffResult.error.code === 'request_limit_exceeded' ? 'request_limit' : 'provider_error' };
      }
    }
    return resultOk({
      pull_request_id: `${candidate.repository.owner}/${candidate.repository.name}#${pull.number}`,
      number: pull.number,
      repository: { owner: candidate.repository.owner, name: candidate.repository.name },
      title: bounded(pull.title, 10_000),
      body: pull.body == null ? null : bounded(pull.body, 100_000),
      state: pull.state,
      merged_at: mergedAt,
      html_url: html.value,
      base_sha: pull.base.sha,
      head_sha: pull.head.sha,
      merge_sha: mergeSha,
      match_sources: [...candidate.sources].sort(),
      ...(sourceRef ? { source_ref: sourceRef } : {}),
      diff,
    });
  }

  private async fetchDiff(repository: RepoConfig, pull: z.infer<typeof pullRequestSchema>, operation: Operation): Promise<GitHubProviderResult<NonNullable<GitHubPullRequestRecord['diff']>>> {
    const url = this.apiUrl(['repos', repository.owner, repository.name, 'pulls', String(pull.number), 'files'], { per_page: String(this.limits.max_files_per_pull_request), page: '1' });
    const response = await this.requestJson(url, operation);
    if (!response.ok) return response;
    const parsed = z.array(pullRequestFileSchema).safeParse(response.value.data);
    if (!parsed.success) return resultError('invalid_response', 'GitHub returned an invalid changed-file list');
    const files: GitHubChangedFile[] = [];
    let usedCharacters = 0;
    let complete = true;
    let reason: 'file_limit' | 'character_limit' | 'request_limit' | 'provider_error' | undefined;
    const fileLimitReached = parsed.data.length >= this.limits.max_files_per_pull_request || this.hasNextPage(response.value.headers);
    if (fileLimitReached) { complete = false; reason = 'file_limit'; }
    for (const file of parsed.data.slice(0, this.limits.max_files_per_pull_request)) {
      if (!safeGitPath(file.filename) || (file.previous_filename !== undefined && !safeGitPath(file.previous_filename))) {
        return resultError('invalid_response', 'GitHub returned an unsafe changed-file path');
      }
      const entry: GitHubChangedFile = {
        filename: file.filename,
        ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}),
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch_state: 'missing',
        omission_reason: 'content_unavailable',
      };
      const patch = file.patch;
      if (patch !== undefined && patch.length <= this.limits.max_file_characters) {
        if (usedCharacters + patch.length <= this.limits.max_diff_characters) {
          entry.patch = patch;
          entry.patch_state = 'patch';
          delete entry.omission_reason;
          usedCharacters += patch.length;
          files.push(entry);
          continue;
        }
        entry.patch_state = 'truncated';
        entry.omission_reason = 'diff_limit';
        complete = false;
        reason ??= 'character_limit';
        files.push(entry);
        continue;
      }
      if (patch !== undefined) {
        entry.patch_state = 'truncated';
        entry.omission_reason = 'file_too_large';
      }
      if (usedCharacters >= this.limits.max_diff_characters) {
        entry.patch_state = 'truncated';
        entry.omission_reason = 'diff_limit';
        complete = false;
        reason ??= 'character_limit';
        files.push(entry);
        continue;
      }
      const fallback = await this.fetchImmutableFileContents(repository, pull, file.filename, operation, this.limits.max_diff_characters - usedCharacters);
      if (!fallback.ok) {
        complete = false;
        reason = fallback.error.code === 'request_limit_exceeded' ? 'request_limit' : 'provider_error';
        operation.errors.push(fallback.error);
        entry.patch_state = 'missing';
        entry.omission_reason = fallback.error.code === 'not_found_or_inaccessible' ? 'missing_at_revision' : 'content_unavailable';
        files.push(entry);
        continue;
      }
      usedCharacters += fallback.value.used_characters;
      if (fallback.value.kind === 'binary') {
        entry.patch_state = 'binary';
        entry.omission_reason = 'binary';
      } else if (fallback.value.kind === 'missing') {
        entry.patch_state = 'missing';
        entry.omission_reason = 'missing_at_revision';
      } else if (fallback.value.kind === 'too_large') {
        entry.patch_state = 'truncated';
        entry.omission_reason = 'file_too_large';
        complete = false;
        reason ??= 'character_limit';
      } else {
        entry.patch_state = 'base_head';
        entry.base_content = fallback.value.base_content;
        entry.head_content = fallback.value.head_content;
        delete entry.omission_reason;
      }
      files.push(entry);
    }
    return resultOk({
      files,
      complete,
      total_files: Math.max(files.length, parsed.data.length),
      ...(reason ? { reason } : {}),
    });
  }

  private async fetchImmutableFileContents(
    repository: RepoConfig,
    pull: z.infer<typeof pullRequestSchema>,
    filename: string,
    operation: Operation,
    remainingCharacters: number,
  ): Promise<GitHubProviderResult<
    | { kind: 'base_head'; base_content: string; head_content: string; used_characters: number }
    | { kind: 'binary'; used_characters: number }
    | { kind: 'missing'; used_characters: number }
    | { kind: 'too_large'; used_characters: number }
  >> {
    const base = await this.fetchFileAtRevision(repository, filename, pull.base.sha, operation);
    if (!base.ok) return base;
    const head = await this.fetchFileAtRevision(repository, filename, pull.head.sha, operation);
    if (!head.ok) return head;
    if (base.value.kind === 'binary' || head.value.kind === 'binary') return resultOk({ kind: 'binary', used_characters: 0 });
    if (base.value.kind === 'too_large' || head.value.kind === 'too_large') return resultOk({ kind: 'too_large', used_characters: 0 });
    if (base.value.kind === 'missing' && head.value.kind === 'missing') return resultOk({ kind: 'missing', used_characters: 0 });
    const baseContent = base.value.kind === 'text' ? base.value.content : '';
    const headContent = head.value.kind === 'text' ? head.value.content : '';
    const used = baseContent.length + headContent.length;
    if (used > remainingCharacters) return resultOk({ kind: 'too_large', used_characters: 0 });
    return resultOk({ kind: 'base_head', base_content: baseContent, head_content: headContent, used_characters: used });
  }

  private async fetchFileAtRevision(repository: RepoConfig, filename: string, revision: string, operation: Operation): Promise<GitHubProviderResult<ImmutableFileContent>> {
    const pathSegments = filename.split('/');
    const url = this.apiUrl(['repos', repository.owner, repository.name, 'contents', ...pathSegments], { ref: revision });
    const response = await this.requestJson(url, operation);
    if (!response.ok) {
      if (response.error.code === 'not_found_or_inaccessible') return resultOk({ kind: 'missing' });
      return response;
    }
    const parsed = contentsSchema.safeParse(response.value.data);
    if (!parsed.success) return resultError('invalid_response', 'GitHub returned invalid immutable file content metadata');
    if (parsed.data.type !== 'file' || parsed.data.encoding !== 'base64') return resultOk({ kind: 'binary' });
    if (parsed.data.size > this.limits.max_file_characters * 4) return resultOk({ kind: 'too_large' });
    let bytes: Buffer;
    try { bytes = Buffer.from(parsed.data.content.replace(/\s/g, ''), 'base64'); } catch { return resultError('invalid_response', 'GitHub returned invalid immutable file content'); }
    if (bytes.length > this.limits.max_file_characters * 4) return resultOk({ kind: 'too_large' });
    if (bytes.includes(0)) return resultOk({ kind: 'binary' });
    try {
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (content.length > this.limits.max_file_characters) return resultOk({ kind: 'too_large' });
      return resultOk({ kind: 'text', content });
    } catch {
      return resultOk({ kind: 'binary' });
    }
  }

  private sourceRef(repository: RepoConfig, number: number, revision: string, locator: string): SourceRef {
    const stable = createHash('sha256').update(`${repository.owner.toLowerCase()}/${repository.name.toLowerCase()}#${number}`).digest('hex').slice(0, 40);
    return { source_id: `github-pr:${stable}`, source_type: 'implementation', revision, locator };
  }

  private validateHtmlUrl(input: string, repository: RepoConfig, number: number): GitHubProviderResult<string> {
    let url: URL;
    try { url = new URL(input); } catch { return resultError('invalid_response', 'GitHub returned an invalid pull request URL'); }
    const expectedHost = this.endpoint.hostname === 'api.github.com' ? 'github.com' : this.endpoint.hostname;
    const expectedPath = `/${repository.owner}/${repository.name}/pull/${number}`.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || url.hostname !== expectedHost || url.pathname.replace(/\/$/, '').toLowerCase() !== expectedPath) {
      return resultError('invalid_response', 'GitHub returned a pull request URL outside the configured repository');
    }
    return resultOk(url.toString());
  }

  private apiUrl(segments: readonly string[], query?: Record<string, string>): URL {
    const url = new URL(this.endpoint.toString());
    const prefix = url.pathname.replace(/\/+$/, '');
    const encoded = segments.map(segment => encodeURIComponent(segment));
    url.pathname = `${prefix}/${encoded.join('/')}`.replace(/\/{2,}/g, '/');
    url.search = '';
    if (query) for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url;
  }

  private hasNextPage(headers: Headers): boolean {
    return /rel="next"/i.test(headers.get('link') ?? '');
  }

  private shouldStop(operation: Operation): boolean {
    if (operation.requests >= this.limits.max_requests) operation.incomplete.add('request_limit');
    return operation.requests >= this.limits.max_requests
      || operation.errors.some(error => error.code === 'rate_limited' || error.code === 'request_limit_exceeded');
  }

  private async requestJson(url: URL, operation: Operation): Promise<GitHubProviderResult<ApiSuccess>> {
    if (operation.requests >= this.limits.max_requests) return resultError('request_limit_exceeded', 'GitHub request limit was reached');
    operation.requests += 1;
    const headers = new Headers({
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'ui-memory-browser-qa-github',
    });
    if (this.token) headers.set('authorization', `Bearer ${this.token}`);
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
      return resultError('provider_unavailable', name === 'TimeoutError' || name === 'AbortError' ? 'GitHub request timed out' : 'GitHub request failed', true);
    }
    if (!response.ok) {
      const retryAfter = parseRetryAfter(response.headers, this.now());
      let rateLimitBody = false;
      if (response.status === 403 && retryAfter === undefined) {
        try { rateLimitBody = /rate limit/i.test((await response.clone().text()).slice(0, 4096)); } catch { /* classification falls back to permission denial */ }
      }
      if (response.status === 429 || retryAfter !== undefined || rateLimitBody) {
        return resultError('rate_limited', 'GitHub rate limit was reached', true, retryAfter ?? 60_000);
      }
      if (response.status === 401 || response.status === 403) return resultError('permission_denied', 'GitHub denied access to the configured repository', false);
      if (response.status === 404) return resultError('not_found_or_inaccessible', 'GitHub resource was not found or is not accessible', false);
      if (response.status >= 500) return resultError('provider_unavailable', 'GitHub service is temporarily unavailable', true);
      return resultError('invalid_request', 'GitHub rejected the read request', false);
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > this.limits.max_response_bytes) return resultError('invalid_response', 'GitHub response exceeded the configured size limit');
    let text: string;
    try { text = await response.text(); } catch { return resultError('invalid_response', 'GitHub response could not be read'); }
    if (Buffer.byteLength(text, 'utf8') > this.limits.max_response_bytes) return resultError('invalid_response', 'GitHub response exceeded the configured size limit');
    let data: unknown;
    try { data = JSON.parse(text) as unknown; } catch { return resultError('invalid_response', 'GitHub returned malformed JSON'); }
    return resultOk({ data, headers: response.headers });
  }
}
