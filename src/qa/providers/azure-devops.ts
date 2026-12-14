import { createHash } from 'node:crypto';
import type { Config } from '../../config/config.js';
import type { PullRequestPort, QaPortResult, QaProjectIdentity, SourceRef } from '../contracts/index.js';

const API_VERSION = '7.1';
const DEFAULT_LIMITS: AzureDevOpsLimits = {
  page_size: 100,
  max_repository_pages: 10,
  max_pull_requests_scanned: 200,
  max_linked_pull_requests: 200,
  max_change_pages: 10,
  max_changes_per_pull_request: 500,
  max_comment_threads: 50,
  max_comments: 100,
  max_comment_chars: 2000,
  max_description_chars: 10_000,
  max_content_bytes_per_file: 16_384,
  max_content_bytes_per_pull_request: 65_536,
  max_json_response_bytes: 1_000_000,
  request_timeout_ms: 20_000,
};

export type AzureDevOpsLimits = {
  page_size: number;
  max_repository_pages: number;
  max_pull_requests_scanned: number;
  max_linked_pull_requests: number;
  max_change_pages: number;
  max_changes_per_pull_request: number;
  max_comment_threads: number;
  max_comments: number;
  max_comment_chars: number;
  max_description_chars: number;
  max_content_bytes_per_file: number;
  max_content_bytes_per_pull_request: number;
  max_json_response_bytes: number;
  request_timeout_ms: number;
};

export type AzureDevOpsAdapterErrorCode =
  | 'invalid_request'
  | 'invalid_reference'
  | 'not_found'
  | 'work_item_unavailable'
  | 'authentication_failed'
  | 'permission_denied'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'invalid_response'
  | 'response_too_large'
  | 'timeout';

export class AzureDevOpsAdapterError extends Error {
  constructor(
    readonly code: AzureDevOpsAdapterErrorCode,
    message: string,
    readonly retryable = false,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AzureDevOpsAdapterError';
  }
}

export type AzureDevOpsDiscoveryInput = {
  project: QaProjectIdentity;
  jira_key: string;
  explicit_pr_urls?: readonly string[];
  branch_names?: readonly string[];
  commit_ids?: readonly string[];
};

export type AzureDevOpsMatchReason =
  | 'jira_key_title'
  | 'jira_key_description'
  | 'jira_key_branch'
  | 'jira_key_commit_message'
  | 'jira_key_commit_id'
  | 'explicit_pr_link'
  | 'branch'
  | 'commit';

export type AzureDevOpsPullRequestStatus = 'merged' | 'active' | 'abandoned' | 'completed_unverified' | 'unknown';
export type AzureDevOpsContentStatus = 'available' | 'binary' | 'truncated' | 'not_applicable' | 'unavailable';

export type AzureDevOpsRevisionContent = {
  revision: string;
  status: AzureDevOpsContentStatus;
  content?: string;
};

export type AzureDevOpsChangedPath = {
  path: string;
  original_path?: string;
  change_type: string;
  before: AzureDevOpsRevisionContent;
  after: AzureDevOpsRevisionContent;
};

export type AzureDevOpsComment = {
  thread_id: number;
  comment_id: number;
  content: string;
  comment_type?: string;
  published_at?: string;
};

export type AzureDevOpsPullRequest = {
  pull_request_id: string;
  title: string;
  description: string;
  repository_project: string;
  repository: string;
  status: AzureDevOpsPullRequestStatus;
  provider_status: string;
  merged: boolean;
  web_url: string;
  matched_by: AzureDevOpsMatchReason[];
  merge_revision?: string;
  source_revision?: string;
  target_revision?: string;
  changes: AzureDevOpsChangedPath[];
  comments: AzureDevOpsComment[];
  completeness: {
    changes_truncated: boolean;
    comments_truncated: boolean;
    content_truncated: boolean;
    metadata_truncated: boolean;
  };
};

export type AzureDevOpsAlternative = Pick<AzureDevOpsPullRequest,
  'pull_request_id' | 'title' | 'description' | 'repository_project' | 'repository' | 'status' | 'provider_status' | 'web_url' | 'matched_by' | 'merge_revision' | 'source_revision' | 'target_revision'> & {
    reason: string;
    metadata_truncated: boolean;
  };

export type AzureDevOpsDiscoveryResult = {
  jira_key: string;
  merged_pull_requests: AzureDevOpsPullRequest[];
  alternatives: AzureDevOpsAlternative[];
  unresolved_references: Array<{ kind: 'jira_key' | 'pull_request_url' | 'branch' | 'commit'; reason: string }>;
  ambiguous_references: Array<{ kind: 'branch' | 'commit'; reference: string; pull_request_ids: string[] }>;
  truncated: boolean;
};

export type AzureDevOpsWorkItemDiscoveryResult = {
  work_item_id: number;
  work_item_title: string;
  work_item_description: string;
  work_item_source_ref: SourceRef;
  work_item_title_truncated: boolean;
  work_item_description_truncated: boolean;
  linked_pull_request_count: number;
  omitted_linked_pull_request_count: number;
  jira_key_evidence: boolean;
  /** Selected Jira issues explicitly evidenced by the work item or an eligible linked PR. */
  matched_jira_keys: string[];
  /** Selected Jira issues with no matching work-item or eligible linked-PR evidence. */
  missing_jira_keys: string[];
  /** Selected issue keys mentioned by each returned Azure DevOps PR. Empty means the linked PR is generic. */
  jira_keys_by_pull_request: Record<string, string[]>;
  conflicting_jira_keys: string[];
  conflicting_references: number;
  out_of_scope_references: number;
  incomplete_references: number;
  truncated: boolean;
  snapshot_truncated: boolean;
  merged_pull_requests: AzureDevOpsPullRequest[];
  alternatives: AzureDevOpsAlternative[];
};

type RepoScope = { project_id: string; repository: string };
type AzureDevOpsPullRequestArtifactReference = { project_id: string; repository_id: string; pull_request_id: number };
type ProviderConfig = { endpoint: string; credential_env?: string };
type PullRequestRecord = {
  raw: Record<string, unknown>;
  repo: RepoScope;
  id: number;
  title: string;
  description: string;
  source_ref: string;
  target_ref: string;
  status: string;
  merge_status: string;
  merge_revision?: string;
  source_revision?: string;
  target_revision?: string;
  commit_ids: string[];
  commit_messages: string[];
  matched_by: Set<AzureDevOpsMatchReason>;
};

type ChangePage = { changeEntries?: unknown[]; nextSkip?: number; nextTop?: number };
type AzureDevOpsAdapterOptions = {
  config: { qa?: Pick<NonNullable<Config['qa']>, 'enabled' | 'sources'>; project: Pick<Config['project'], 'id'> };
  strict_work_item_scope?: { project_id: string; project_name: string };
  include_pr_comments?: boolean;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  limits?: Partial<AzureDevOpsLimits>;
};

class ResponseLimitError extends Error {}

export class AzureDevOpsPullRequestAdapter implements PullRequestPort {
  private readonly qa;
  private readonly projectId: string;
  private readonly provider?: ProviderConfig;
  private readonly endpoint?: URL;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly limits: AzureDevOpsLimits;
  private readonly includePrComments: boolean;
  private readonly strictWorkItemScope: AzureDevOpsAdapterOptions['strict_work_item_scope'];

  constructor(options: AzureDevOpsAdapterOptions) {
    this.qa = options.config.qa;
    this.strictWorkItemScope = options.strict_work_item_scope;
    this.includePrComments = options.include_pr_comments !== false;
    this.projectId = options.config.project.id;
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    validateLimits(this.limits);
    this.provider = this.qa?.sources?.providers.find(item => item.id === 'azure_devops');
    if (this.provider) {
      try {
        const endpoint = new URL(this.provider.endpoint);
        if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
          throw new Error('invalid endpoint');
        }
        this.endpoint = endpoint;
      } catch {
        throw new AzureDevOpsAdapterError('invalid_request', 'Azure DevOps endpoint configuration is invalid.');
      }
    }
  }

  async discover(input: AzureDevOpsDiscoveryInput): Promise<AzureDevOpsDiscoveryResult> {
    const jiraKey = normalizeJiraKey(input.jira_key);
    this.assertConfigured(input.project);
    const jiraProjectKey = jiraKey.slice(0, jiraKey.lastIndexOf('-'));
    const repos = this.getRepositories(jiraProjectKey);
    if (repos.length === 0) throw new AzureDevOpsAdapterError('invalid_reference', 'No Azure DevOps repository is configured for this Jira project.');

    const unresolved: AzureDevOpsDiscoveryResult['unresolved_references'] = [];
    let truncated = hasDroppedInputs(input);
    const explicit = new Map<string, { repo: RepoScope; id: number }>();
    for (const url of boundedStrings(input.explicit_pr_urls, 100)) {
      const resolved = this.resolvePullRequestUrl(url, repos);
      if (!resolved) {
        unresolved.push({ kind: 'pull_request_url', reason: 'outside_configured_repositories' });
        continue;
      }
      explicit.set(recordKey(resolved.repo, resolved.id), resolved);
    }

    const branches = boundedStrings(input.branch_names, 100).map(value => value.trim()).filter(Boolean);
    const commits = boundedStrings(input.commit_ids, 100).map(value => value.trim().toLowerCase()).filter(Boolean);
    const records = new Map<string, PullRequestRecord>();
    let scanned = 0;
    const perRepositoryScanLimit = Math.max(1, Math.ceil(this.limits.max_pull_requests_scanned / repos.length));

    for (const [repoIndex, repo] of repos.entries()) {
      const listed = await this.listPullRequests(repo);
      truncated ||= listed.truncated;
      let scanLimitHit = false;
      let scannedInRepository = 0;
      for (const raw of listed.items) {
        if (scanned >= this.limits.max_pull_requests_scanned || scannedInRepository >= perRepositoryScanLimit) {
          truncated = true;
          scanLimitHit = true;
          break;
        }
        const id = numberValue(raw.pullRequestId);
        if (!id) continue;
        scanned += 1;
        scannedInRepository += 1;
        let detail: Record<string, unknown>;
        try {
          detail = await this.getPullRequest(repo, id, true);
        } catch (error) {
          if (!(error instanceof AzureDevOpsAdapterError) || error.code !== 'response_too_large') throw error;
          detail = raw;
          truncated = true;
        }
        const record = makeRecord(detail, repo, id);
        this.addKeyReasons(record, jiraKey);
        this.addInputReasons(record, branches, commits);
        records.set(recordKey(repo, id), record);
      }
      if (scanned >= this.limits.max_pull_requests_scanned) {
        if (repoIndex < repos.length - 1) truncated = true;
        break;
      }
      if (scanLimitHit && listed.truncated) truncated = true;
    }

    for (const ref of explicit.values()) {
      const key = recordKey(ref.repo, ref.id);
      if (records.has(key)) {
        records.get(key)!.matched_by.add('explicit_pr_link');
        continue;
      }
      try {
        const detail = await this.getPullRequest(ref.repo, ref.id, true);
        const record = makeRecord(detail, ref.repo, ref.id);
        this.addKeyReasons(record, jiraKey);
        this.addInputReasons(record, branches, commits);
        record.matched_by.add('explicit_pr_link');
        records.set(key, record);
      } catch (error) {
        if (error instanceof AzureDevOpsAdapterError && error.code === 'not_found') {
          unresolved.push({ kind: 'pull_request_url', reason: 'pull_request_not_found' });
          continue;
        }
        throw error;
      }
    }

    const candidates = [...records.values()].filter(record => record.matched_by.size > 0);
    const ambiguities = this.findAmbiguities(candidates, branches, commits);
    const merged: AzureDevOpsPullRequest[] = [];
    const alternatives: AzureDevOpsAlternative[] = [];
    for (const record of candidates) {
      const status = await this.classify(record);
      if (status.merged) {
        merged.push(await this.getSnapshot(record, status.revision!));
      } else {
        alternatives.push({
          pull_request_id: formatAzureDevOpsPullRequestId(record.repo, record.id),
          title: truncateText(record.title, 300),
          description: truncateText(record.description, this.limits.max_description_chars),
          repository_project: record.repo.project_id,
          repository: record.repo.repository,
          status: status.status,
          provider_status: record.status,
          web_url: this.webUrl(record.repo, record.id),
          matched_by: [...record.matched_by].sort(),
          merge_revision: record.merge_revision,
          source_revision: record.source_revision,
          target_revision: record.target_revision,
          reason: status.reason,
          metadata_truncated: record.title.length > 300 || record.description.length > this.limits.max_description_chars,
        });
      }
    }

    for (const branch of branches) {
      if (!candidates.some(record => branchMatches(record.source_ref, branch) || branchMatches(record.target_ref, branch))) {
        unresolved.push({ kind: 'branch', reason: 'no_matching_pull_request' });
      }
    }
    for (const commit of commits) {
      if (!candidates.some(record => record.commit_ids.some(id => id.toLowerCase() === commit))) {
        unresolved.push({ kind: 'commit', reason: 'no_matching_pull_request' });
      }
    }
    if (!candidates.some(record => [...record.matched_by].some(reason => reason.startsWith('jira_key_')))) {
      unresolved.push({ kind: 'jira_key', reason: 'no_matching_pull_request' });
    }

    return {
      jira_key: jiraKey,
      merged_pull_requests: merged,
      alternatives,
      unresolved_references: unresolved,
      ambiguous_references: ambiguities,
      truncated,
    };
  }

  /** Resolve only pull requests explicitly related to the supplied Azure DevOps work item. */
  async discoverForWorkItem(input: { project: QaProjectIdentity; jira_key: string; jira_keys?: readonly string[]; work_item_id: number }): Promise<AzureDevOpsWorkItemDiscoveryResult> {
    const jiraKey = normalizeJiraKey(input.jira_key);
    const explicitSelection = input.jira_keys !== undefined;
    const selectedJiraKeys = [...new Set((input.jira_keys ?? [jiraKey]).map(normalizeJiraKey))].sort();
    if (selectedJiraKeys.length < 1 || selectedJiraKeys.length > 10
      || selectedJiraKeys.some(key => key.slice(0, key.lastIndexOf('-')) !== jiraKey.slice(0, jiraKey.lastIndexOf('-')))) {
      throw new AzureDevOpsAdapterError('invalid_request', 'Select between one and ten Jira issue keys from the same Jira project.');
    }
    if (!Number.isSafeInteger(input.work_item_id) || input.work_item_id < 1 || input.work_item_id > 2_147_483_647) {
      throw new AzureDevOpsAdapterError('invalid_request', 'Azure DevOps work item ID must be a positive 32-bit integer.');
    }
    this.assertConfigured(input.project);
    const jiraProjectKey = jiraKey.slice(0, jiraKey.lastIndexOf('-'));
    const repos = this.getRepositories(jiraProjectKey);
    if (repos.length === 0) throw new AzureDevOpsAdapterError('invalid_reference', 'No Azure DevOps repository is configured for this Jira project.');

    let workItem: Record<string, unknown>;
    try {
      workItem = await this.getWorkItem(input.work_item_id);
    } catch (error) {
      if (error instanceof AzureDevOpsAdapterError
        && ['not_found', 'permission_denied', 'authentication_failed'].includes(error.code)) {
        throw new AzureDevOpsAdapterError('work_item_unavailable', 'The Azure DevOps work item was not found or is not readable.');
      }
      throw error;
    }
    const fields = asRecord(workItem.fields) ?? {};
    if (this.strictWorkItemScope && fields['System.TeamProject'] !== this.strictWorkItemScope.project_name) {
      throw new AzureDevOpsAdapterError('permission_denied', 'The work item is outside the configured Azure DevOps project.');
    }
    const workItemTitle = stringValue(fields['System.Title']) ?? '';
    const workItemDescription = stringValue(fields['System.Description']) ?? '';
    const workItemTitleTruncated = workItemTitle.length > 500;
    const workItemDescriptionTruncated = workItemDescription.length > this.limits.max_description_chars;
    const workItemRevision = numericIdentifier(workItem.rev);
    const workItemSourceRef: SourceRef = {
      source_id: `ado-work-item:${input.work_item_id}`,
      source_type: 'observed_evidence',
      revision: workItemRevision === undefined
        ? `sha256:${createHash('sha256').update(JSON.stringify([workItemTitle, workItemDescription])).digest('hex')}`
        : `ado-rev:${workItemRevision}`,
      locator: this.workItemWebUrl(input.work_item_id),
    };
    const rawRelations = workItem.relations;
    if (rawRelations !== undefined && !Array.isArray(rawRelations)) {
      throw new AzureDevOpsAdapterError('invalid_response', 'Azure DevOps returned invalid work item relations.');
    }

    const references = new Map<string, AzureDevOpsPullRequestArtifactReference>();
    let incompleteReferences = 0;
    let truncated = false;
    let snapshotTruncated = false;
    for (const raw of arrayValue(rawRelations)) {
      const relation = asRecord(raw);
      if (!relation) { incompleteReferences += 1; continue; }
      const url = stringValue(relation.url) ?? '';
      const attributes = asRecord(relation.attributes);
      const isPullRequest = url.toLowerCase().startsWith('vstfs:///git/pullrequestid/')
        || (stringValue(attributes?.name) ?? '').toLowerCase().includes('pull request');
      if (!isPullRequest) continue;
      const reference = parseAzureDevOpsPullRequestArtifact(url);
      if (!reference) { incompleteReferences += 1; continue; }
      references.set(`${reference.project_id.toLowerCase()}\u0000${reference.repository_id.toLowerCase()}\u0000${reference.pull_request_id}`, reference);
    }

    const allReferences = [...references.values()];
    if (allReferences.length > this.limits.max_linked_pull_requests) {
      incompleteReferences += allReferences.length - this.limits.max_linked_pull_requests;
      allReferences.length = this.limits.max_linked_pull_requests;
      truncated = true;
    }

    let outOfScopeReferences = 0;
    let conflictingReferences = 0;
    const mergedPullRequests: AzureDevOpsPullRequest[] = [];
    const alternatives: AzureDevOpsAlternative[] = [];
    const linkedKeyMentions: string[] = [];
    const jiraKeysByPullRequest = new Map<string, string[]>();
    const processed = await mapConcurrent(allReferences, 3, async reference => {
      if (this.strictWorkItemScope && (reference.project_id.toLowerCase() !== this.strictWorkItemScope.project_id.toLowerCase()
        || !repos.some(repo => repo.project_id.toLowerCase() === reference.project_id.toLowerCase()
          && repo.repository.toLowerCase() === reference.repository_id.toLowerCase()))) return { kind: 'out_of_scope' as const };
      let detail: Record<string, unknown>;
      try {
        detail = await this.getLinkedPullRequest(reference);
      } catch (error) {
        if (error instanceof AzureDevOpsAdapterError
          && ['not_found', 'permission_denied', 'authentication_failed', 'invalid_response', 'response_too_large'].includes(error.code)) return { kind: 'incomplete' as const };
        throw error;
      }
      const repositoryData = asRecord(detail.repository);
      const projectData = asRecord(repositoryData?.project);
      const actualRepositoryId = stringValue(repositoryData?.id);
      const actualProjectId = stringValue(projectData?.id);
      const pullRequestId = numberValue(detail.pullRequestId);
      if (!repositoryData || !projectData || !actualRepositoryId || !actualProjectId
        || actualRepositoryId.toLowerCase() !== reference.repository_id.toLowerCase()
        || actualProjectId.toLowerCase() !== reference.project_id.toLowerCase()
        || pullRequestId !== reference.pull_request_id) return { kind: 'incomplete' as const };

      const allowed = repos.filter(repo => identifierMatches(repo.project_id, [actualProjectId, stringValue(projectData.name) ?? ''])
        && identifierMatches(repo.repository, [actualRepositoryId, stringValue(repositoryData.name) ?? '']));
      if (allowed.length === 0) return { kind: 'out_of_scope' as const };
      if (allowed.length > 1) return { kind: 'incomplete' as const };

      const workItemRefs = detail.workItemRefs;
      if (workItemRefs !== undefined && !Array.isArray(workItemRefs)) return { kind: 'incomplete' as const };
      if (Array.isArray(workItemRefs)
        && !workItemRefs.some(ref => numericIdentifier(asRecord(ref)?.id) === input.work_item_id)) return { kind: 'conflict' as const };

      const record = makeRecord(detail, allowed[0]!, pullRequestId);
      record.matched_by.add('explicit_pr_link');
      for (const key of selectedJiraKeys) this.addKeyReasons(record, key);
      const prJiraMentions = jiraKeyMentions([record.title, record.description, record.source_ref, record.target_ref, ...record.commit_messages]);
      const matchedPrJiraKeys = prJiraMentions.filter(key => selectedJiraKeys.includes(key));
      const prKey = formatAzureDevOpsPullRequestId(record.repo, record.id);
      // Keep this mapping safe for callers that need to attribute implementation evidence
      // to individual Jira tickets. Never infer that an unrelated Jira key is selected.
      jiraKeysByPullRequest.set(prKey, matchedPrJiraKeys);
      if (explicitSelection && prJiraMentions.length > 0 && matchedPrJiraKeys.length === 0) {
        // This linked PR belongs to an unselected ticket. It was still resolved and
        // checked against repository scope and the requested work item above, but is
        // deliberately excluded from the selected QA run.
        return { kind: 'unselected' as const };
      }
      linkedKeyMentions.push(...prJiraMentions);
      const status = await this.classify(record);
      if (!status.merged) {
        return {
          kind: 'alternative' as const,
          alternative: {
            pull_request_id: formatAzureDevOpsPullRequestId(record.repo, record.id),
            title: truncateText(record.title, 300),
            description: truncateText(record.description, this.limits.max_description_chars),
            repository_project: record.repo.project_id,
            repository: record.repo.repository,
            status: status.status,
            provider_status: record.status,
            web_url: this.webUrl(record.repo, record.id),
            matched_by: [...record.matched_by].sort(),
            merge_revision: record.merge_revision,
            source_revision: record.source_revision,
            target_revision: record.target_revision,
            reason: status.reason,
            metadata_truncated: record.title.length > 300 || record.description.length > this.limits.max_description_chars,
          } satisfies AzureDevOpsAlternative,
        };
      }
      const snapshot = await this.getSnapshot(record, status.revision!);
      return { kind: 'merged' as const, snapshot };
    });

    for (const result of processed) {
      if (result.kind === 'out_of_scope') { outOfScopeReferences += 1; continue; }
      if (result.kind === 'incomplete') { incompleteReferences += 1; continue; }
      if (result.kind === 'conflict') { conflictingReferences += 1; continue; }
      if (result.kind === 'unselected') continue;
      if (result.kind === 'alternative') {
        alternatives.push(result.alternative);
        if (result.alternative.metadata_truncated) snapshotTruncated = true;
        continue;
      }
      mergedPullRequests.push(result.snapshot);
      if (result.snapshot.completeness.changes_truncated || result.snapshot.completeness.comments_truncated || result.snapshot.completeness.content_truncated || result.snapshot.completeness.metadata_truncated) snapshotTruncated = true;
    }
    if (workItemTitleTruncated || workItemDescriptionTruncated) snapshotTruncated = true;

    if (allReferences.length === 0 && incompleteReferences === 0 && !truncated && arrayValue(rawRelations).some(raw => {
      const relation = asRecord(raw);
      return (stringValue(asRecord(relation?.attributes)?.name) ?? '').toLowerCase().includes('pull request');
    })) incompleteReferences += 1;

    const workItemKeys = jiraKeyMentions([workItemTitle, workItemDescription]);
    const allKeyMentions = [...workItemKeys, ...linkedKeyMentions];
    const matchedJiraKeys = selectedJiraKeys.filter(key => allKeyMentions.includes(key));
    const missingJiraKeys = selectedJiraKeys.filter(key => !matchedJiraKeys.includes(key));
    const conflicts = explicitSelection ? [] : [...new Set(allKeyMentions.filter(key => key !== jiraKey))].sort();
    const eligiblePullRequestKeys = new Set([...mergedPullRequests, ...alternatives].map(item => item.pull_request_id));
    const eligibleJiraKeysByPullRequest = Object.fromEntries([...jiraKeysByPullRequest].filter(([key]) => eligiblePullRequestKeys.has(key)));
    return {
      work_item_id: input.work_item_id,
      work_item_title: truncateText(workItemTitle, 500),
      work_item_description: truncateText(workItemDescription, this.limits.max_description_chars),
      work_item_source_ref: workItemSourceRef,
      work_item_title_truncated: workItemTitleTruncated,
      work_item_description_truncated: workItemDescriptionTruncated,
      linked_pull_request_count: allReferences.length,
      omitted_linked_pull_request_count: references.size - allReferences.length,
      jira_key_evidence: missingJiraKeys.length === 0,
      matched_jira_keys: matchedJiraKeys,
      missing_jira_keys: missingJiraKeys,
      jira_keys_by_pull_request: eligibleJiraKeysByPullRequest,
      conflicting_jira_keys: conflicts,
      conflicting_references: conflictingReferences,
      out_of_scope_references: outOfScopeReferences,
      incomplete_references: incompleteReferences,
      truncated,
      snapshot_truncated: snapshotTruncated,
      merged_pull_requests: mergedPullRequests,
      alternatives,
    };
  }

  async getSourceRefs(input: { project: QaProjectIdentity; pull_request_id: string; revision?: string }): Promise<QaPortResult<SourceRef[]>> {
    try {
      this.assertConfigured(input.project);
      const ref = parseAzureDevOpsPullRequestId(input.pull_request_id);
      if (!ref || !this.isRepositoryAllowed(ref.repo)) {
        return failure('invalid_reference', 'The Azure DevOps pull request reference is invalid or not configured.');
      }
      const detail = await this.getPullRequest(ref.repo, ref.id, true);
      const record = makeRecord(detail, ref.repo, ref.id);
      const merge = await this.classify(record);
      if (!merge.merged || !merge.revision) return failure('invalid_reference', 'The Azure DevOps pull request is not verified as merged.');
      if (input.revision && input.revision.toLowerCase() !== merge.revision.toLowerCase()) {
        return failure('stale_revision', 'The requested Azure DevOps revision is no longer current.');
      }
      return {
        ok: true,
        value: [{
          source_id: sourceId(ref.repo, ref.id),
          source_type: 'implementation',
          revision: merge.revision,
          locator: this.webUrl(ref.repo, ref.id),
        }],
      };
    } catch (error) {
      return { ok: false, error: toQaFailure(error) };
    }
  }

  private assertConfigured(project: QaProjectIdentity): void {
    if (project.project_id !== this.projectId) throw new AzureDevOpsAdapterError('invalid_reference', 'The QA project is not configured for this adapter.');
    if (!this.qa?.enabled || !this.qa.sources?.allowed_providers.includes('azure_devops') || !this.provider || !this.endpoint) {
      throw new AzureDevOpsAdapterError('invalid_reference', 'Azure DevOps is not enabled and allowlisted for this project.');
    }
  }

  private getRepositories(jiraProjectKey: string): RepoScope[] {
    const mappings = this.qa?.sources?.project_repository_mappings ?? [];
    const matching = mappings.find(mapping => mapping.project_id.toLowerCase() === jiraProjectKey.toLowerCase());
    return (matching?.repositories ?? [])
      .filter(item => item.provider === 'azure_devops')
      .map(item => ({ project_id: item.project_id, repository: item.repository }));
  }

  private isRepositoryAllowed(repo: RepoScope): boolean {
    return (this.qa?.sources?.project_repository_mappings ?? []).some(mapping =>
      mapping.repositories.some(item => item.provider === 'azure_devops'
        && item.project_id === repo.project_id && item.repository === repo.repository));
  }

  private resolvePullRequestUrl(value: string, repos: readonly RepoScope[]): { repo: RepoScope; id: number } | undefined {
    try {
      const candidate = new URL(value);
      if (!this.endpoint || candidate.origin !== this.endpoint.origin || candidate.username || candidate.password) return undefined;
      const path = candidate.pathname.split('/').filter(Boolean).map(segment => decodeURIComponent(segment));
      const root = this.endpoint.pathname.split('/').filter(Boolean).map(segment => decodeURIComponent(segment));
      if (root.some((segment, index) => path[index] !== segment)) return undefined;
      const rest = path.slice(root.length);
      for (const repo of repos) {
        if (rest.length !== 5 || rest[1] !== '_git' || rest[3] !== 'pullrequest') continue;
        if (rest[0] !== repo.project_id || rest[2] !== repo.repository) continue;
        if (!/^\d+$/.test(rest[4] ?? '')) continue;
        const id = Number(rest[4]);
        if (Number.isSafeInteger(id) && id > 0) return { repo, id };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async listPullRequests(repo: RepoScope): Promise<{ items: Record<string, unknown>[]; truncated: boolean }> {
    const items: Record<string, unknown>[] = [];
    let skip = 0;
    let truncated = false;
    for (let page = 0; page < this.limits.max_repository_pages; page += 1) {
      const url = this.apiUrl(repo, ['pullrequests'], {
        'searchCriteria.status': 'all',
        '$top': String(this.limits.page_size),
        '$skip': String(skip),
        'api-version': API_VERSION,
      });
      let response: unknown;
      try {
        response = await this.getJson(url);
      } catch (error) {
        if (!(error instanceof AzureDevOpsAdapterError) || error.code !== 'response_too_large') throw error;
        return { items, truncated: true };
      }
      const pageItems = recordArray(asRecord(response)?.value);
      items.push(...pageItems);
      if (pageItems.length < this.limits.page_size) return { items, truncated };
      skip += pageItems.length;
    }
    truncated = true;
    return { items, truncated };
  }

  private async getPullRequest(repo: RepoScope, id: number, includeCommits: boolean): Promise<Record<string, unknown>> {
    const url = this.apiUrl(repo, ['pullrequests', String(id)], {
      includeCommits: String(includeCommits),
      includeWorkItemRefs: 'true',
      maxCommentLength: String(this.limits.max_description_chars),
      'api-version': API_VERSION,
    });
    const result = asRecord(await this.getJson(url));
    if (!result || numberValue(result.pullRequestId) !== id) throw new AzureDevOpsAdapterError('invalid_response', 'Azure DevOps returned an invalid pull request response.');
    return result;
  }

  private async getWorkItem(id: number): Promise<Record<string, unknown>> {
    const url = this.organizationApiUrl([...(this.strictWorkItemScope ? [this.strictWorkItemScope.project_id] : []), '_apis', 'wit', 'workitems', String(id)], {
      '$expand': 'relations',
      'api-version': API_VERSION,
    });
    const result = asRecord(await this.getJson(url));
    if (!result || numberValue(result.id) !== id) {
      throw new AzureDevOpsAdapterError('invalid_response', 'Azure DevOps returned an invalid work item response.');
    }
    return result;
  }

  private async getLinkedPullRequest(reference: AzureDevOpsPullRequestArtifactReference): Promise<Record<string, unknown>> {
    const url = this.organizationApiUrl([...(this.strictWorkItemScope ? [this.strictWorkItemScope.project_id] : []), '_apis', 'git', 'repositories', reference.repository_id, 'pullRequests', String(reference.pull_request_id)], {
      includeCommits: 'true',
      includeWorkItemRefs: 'true',
      maxCommentLength: String(this.limits.max_description_chars),
      'api-version': API_VERSION,
    });
    const result = asRecord(await this.getJson(url));
    if (!result || numberValue(result.pullRequestId) !== reference.pull_request_id) {
      throw new AzureDevOpsAdapterError('invalid_response', 'Azure DevOps returned an invalid linked pull request response.');
    }
    return result;
  }

  private async getJson(url: URL, maxBytes = this.limits.max_json_response_bytes): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.provider?.credential_env) {
      const token = this.env[this.provider.credential_env];
      if (!token) throw new AzureDevOpsAdapterError('authentication_failed', 'The configured Azure DevOps credential is unavailable.');
      headers.Authorization = `Basic ${Buffer.from(`:${token}`).toString('base64')}`;
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(this.limits.request_timeout_ms),
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new AzureDevOpsAdapterError('timeout', 'The Azure DevOps request timed out.', true);
      }
      throw new AzureDevOpsAdapterError('provider_unavailable', 'Azure DevOps could not complete the read request.', true);
    }
    if (!response.ok) {
      const status = response.status;
      if (status === 401) throw new AzureDevOpsAdapterError('authentication_failed', 'Azure DevOps rejected the configured credential.');
      if (status === 403) throw new AzureDevOpsAdapterError('permission_denied', 'Azure DevOps denied read access to the configured repository.');
      if (status === 413) throw new AzureDevOpsAdapterError('response_too_large', 'Azure DevOps response exceeded the configured adapter bound.');
      if (status === 404) throw new AzureDevOpsAdapterError('not_found', 'The configured Azure DevOps resource was not found.');
      if (status === 429) {
        const retryAfter = Number(response.headers.get('retry-after'));
        throw new AzureDevOpsAdapterError('rate_limited', 'Azure DevOps rate-limited the read request.', true,
          Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 300_000) : undefined);
      }
      throw new AzureDevOpsAdapterError('provider_unavailable', 'Azure DevOps returned an unsuccessful read response.', status >= 500);
    }
    try {
      return await readBoundedJson(response, maxBytes);
    } catch (error) {
      if (error instanceof ResponseLimitError) throw new AzureDevOpsAdapterError('response_too_large', 'Azure DevOps response exceeded the configured adapter bound.');
      throw new AzureDevOpsAdapterError('invalid_response', 'Azure DevOps returned an invalid JSON response.');
    }
  }

  private addKeyReasons(record: PullRequestRecord, jiraKey: string): void {
    if (hasExactIdentifier(record.title, jiraKey)) record.matched_by.add('jira_key_title');
    if (hasExactIdentifier(record.description, jiraKey)) record.matched_by.add('jira_key_description');
    if (hasExactIdentifier(record.source_ref, jiraKey) || hasExactIdentifier(record.target_ref, jiraKey)) record.matched_by.add('jira_key_branch');
    if (record.commit_messages.some(message => hasExactIdentifier(message, jiraKey))) record.matched_by.add('jira_key_commit_message');
    if (record.commit_ids.some(id => id.toLowerCase() === jiraKey.toLowerCase())) record.matched_by.add('jira_key_commit_id');
  }

  private addInputReasons(record: PullRequestRecord, branches: readonly string[], commits: readonly string[]): void {
    if (branches.some(branch => branchMatches(record.source_ref, branch) || branchMatches(record.target_ref, branch))) record.matched_by.add('branch');
    const knownCommits = [record.merge_revision, record.source_revision, record.target_revision, ...record.commit_ids]
      .filter((value): value is string => Boolean(value)).map(value => value.toLowerCase());
    if (commits.some(commit => knownCommits.includes(commit))) record.matched_by.add('commit');
  }

  private findAmbiguities(records: readonly PullRequestRecord[], branches: readonly string[], commits: readonly string[]): AzureDevOpsDiscoveryResult['ambiguous_references'] {
    const result: AzureDevOpsDiscoveryResult['ambiguous_references'] = [];
    for (const branch of branches) {
      const matches = records.filter(record => branchMatches(record.source_ref, branch) || branchMatches(record.target_ref, branch));
      if (matches.length > 1) result.push({ kind: 'branch', reference: branch, pull_request_ids: matches.map(record => formatAzureDevOpsPullRequestId(record.repo, record.id)) });
    }
    for (const commit of commits) {
      const matches = records.filter(record => [record.merge_revision, record.source_revision, record.target_revision, ...record.commit_ids]
        .some(id => id?.toLowerCase() === commit.toLowerCase()));
      if (matches.length > 1) result.push({ kind: 'commit', reference: commit, pull_request_ids: matches.map(record => formatAzureDevOpsPullRequestId(record.repo, record.id)) });
    }
    return result;
  }

  private async classify(record: PullRequestRecord): Promise<{ merged: boolean; status: AzureDevOpsPullRequestStatus; revision?: string; reason: string }> {
    if (record.status.toLowerCase() === 'active') return { merged: false, status: 'active', reason: 'pull_request_is_open' };
    if (record.status.toLowerCase() === 'abandoned') return { merged: false, status: 'abandoned', reason: 'pull_request_was_abandoned' };
    if (record.status.toLowerCase() !== 'completed' || record.merge_status.toLowerCase() !== 'succeeded' || !record.merge_revision) {
      return { merged: false, status: record.status.toLowerCase() === 'completed' ? 'completed_unverified' : 'unknown', reason: 'merge_revision_or_status_unverified' };
    }
    if (!/^[a-f0-9]{40}$/i.test(record.merge_revision)) {
      return { merged: false, status: 'completed_unverified', reason: 'merge_revision_is_invalid' };
    }
    try {
      const commitUrl = this.apiUrl(record.repo, ['commits', record.merge_revision], { 'api-version': API_VERSION });
      const commit = asRecord(await this.getJson(commitUrl));
      if (stringValue(commit?.commitId)?.toLowerCase() !== record.merge_revision.toLowerCase()) {
        return { merged: false, status: 'completed_unverified', reason: 'merge_revision_did_not_verify' };
      }
      return { merged: true, status: 'merged', revision: record.merge_revision, reason: 'merged_revision_verified' };
    } catch (error) {
      if (error instanceof AzureDevOpsAdapterError && (error.code === 'not_found' || error.code === 'invalid_response')) {
        return { merged: false, status: 'completed_unverified', reason: 'merge_revision_did_not_verify' };
      }
      throw error;
    }
  }

  private async getSnapshot(record: PullRequestRecord, revision: string): Promise<AzureDevOpsPullRequest> {
    const baseRevision = record.target_revision;
    const sourceRevision = record.source_revision;
    const changes: AzureDevOpsChangedPath[] = [];
    let changesTruncated = false;
    let contentTruncated = false;
    let remainingContentBytes = this.limits.max_content_bytes_per_pull_request;
    try {
      const iterationsUrl = this.apiUrl(record.repo, ['pullrequests', String(record.id), 'iterations'], { 'api-version': API_VERSION });
      const iterations = recordArray(asRecord(await this.getJson(iterationsUrl))?.value);
      const lastIteration = iterations.reduce<Record<string, unknown> | undefined>((latest, item) =>
        !latest || numberValue(item.id) > numberValue(latest.id) ? item : latest, undefined);
      const iterationId = numberValue(lastIteration?.id);
      const fallbackBase = stringValue(asRecord(lastIteration?.commonRefCommit)?.commitId);
      const immutableBase = baseRevision ?? fallbackBase ?? stringValue(asRecord(lastIteration?.targetRefCommit)?.commitId);
      const immutableHead = revision || sourceRevision;
      if (!iterationId || !immutableBase || !immutableHead) {
        changesTruncated = true;
      } else {
        let skip = 0;
        let top = this.limits.page_size;
        for (let page = 0; page < this.limits.max_change_pages; page += 1) {
          const changesUrl = this.apiUrl(record.repo, ['pullrequests', String(record.id), 'iterations', String(iterationId), 'changes'], {
            '$top': String(top), '$skip': String(skip), 'api-version': API_VERSION,
          });
          const data = asRecord(await this.getJson(changesUrl)) as ChangePage;
          const entries = recordArray(data.changeEntries);
          for (const entry of entries) {
            if (changes.length >= this.limits.max_changes_per_pull_request) {
              changesTruncated = true;
              break;
            }
            const parsed = await this.getChangedPath(record.repo, entry, immutableBase, immutableHead, remainingContentBytes);
            remainingContentBytes = Math.max(0, remainingContentBytes - parsed.content_bytes);
            contentTruncated ||= parsed.content_truncated;
            changes.push(parsed.change);
          }
          if (changesTruncated) break;
          const nextSkip = numberValue(data.nextSkip);
          const nextTop = numberValue(data.nextTop);
          if (!nextSkip || !nextTop) break;
          skip = nextSkip;
          top = Math.min(nextTop, this.limits.page_size);
          if (page === this.limits.max_change_pages - 1) changesTruncated = true;
        }
      }
    } catch (error) {
      if (!(error instanceof AzureDevOpsAdapterError)) throw error;
      changesTruncated = true;
    }

    let comments: AzureDevOpsComment[] = [];
    let commentsTruncated = false;
    if (this.includePrComments) try {
      const threadsUrl = this.apiUrl(record.repo, ['pullrequests', String(record.id), 'threads'], { 'api-version': API_VERSION });
      const threads = recordArray(asRecord(await this.getJson(threadsUrl))?.value);
      commentsTruncated = threads.length > this.limits.max_comment_threads;
      let remainingChars = this.limits.max_comment_chars;
      for (const thread of threads.slice(0, this.limits.max_comment_threads)) {
        const threadId = numberValue(thread.id);
        for (const raw of recordArray(thread.comments)) {
          if (raw.isDeleted === true) continue;
          if (comments.length >= this.limits.max_comments || remainingChars <= 0) {
            commentsTruncated = true;
            break;
          }
          const original = stringValue(raw.content) ?? '';
          const content = truncateText(original, Math.min(remainingChars, this.limits.max_comment_chars));
          if (content.length < original.length) commentsTruncated = true;
          remainingChars -= content.length;
          comments.push({
            thread_id: threadId,
            comment_id: numberValue(raw.id),
            content,
            comment_type: stringValue(raw.commentType),
            published_at: stringValue(raw.publishedDate),
          });
        }
        if (comments.length >= this.limits.max_comments || remainingChars <= 0) break;
      }
    } catch {
      commentsTruncated = true;
    }

    return {
      pull_request_id: formatAzureDevOpsPullRequestId(record.repo, record.id),
      title: truncateText(record.title, 300),
      description: truncateText(record.description, this.limits.max_description_chars),
      repository_project: record.repo.project_id,
      repository: record.repo.repository,
      status: 'merged',
      provider_status: record.status,
      merged: true,
      web_url: this.webUrl(record.repo, record.id),
      matched_by: [...record.matched_by].sort(),
      merge_revision: revision,
      source_revision: sourceRevision,
      target_revision: baseRevision,
      changes,
      comments,
      completeness: {
        changes_truncated: changesTruncated,
        comments_truncated: commentsTruncated,
        content_truncated: contentTruncated,
        metadata_truncated: record.title.length > 300 || record.description.length > this.limits.max_description_chars,
      },
    };
  }

  private async getChangedPath(repo: RepoScope, raw: Record<string, unknown>, base: string, head: string, remainingBytes: number): Promise<{ change: AzureDevOpsChangedPath; content_bytes: number; content_truncated: boolean }> {
    const item = asRecord(raw.item);
    const path = stringValue(item?.path) ?? stringValue(raw.sourceServerItem) ?? '';
    const originalPath = stringValue(raw.originalPath) ?? stringValue(item?.originalPath);
    const type = (stringValue(raw.changeType) ?? 'unknown').toLowerCase();
    const oldPath = originalPath ?? path;
    let contentBytes = 0;
    let truncated = false;
    let before: AzureDevOpsRevisionContent;
    let after: AzureDevOpsRevisionContent;
    if (type.includes('add') || type.includes('undelete')) {
      before = { revision: base, status: 'not_applicable' };
    } else {
      const result = await this.getItemContent(repo, oldPath, base, remainingBytes);
      before = result.content;
      contentBytes += result.bytes;
      truncated ||= result.truncated;
    }
    if (type.includes('delete')) {
      after = { revision: head, status: 'not_applicable' };
    } else {
      const result = await this.getItemContent(repo, path, head, Math.max(0, remainingBytes - contentBytes));
      after = result.content;
      contentBytes += result.bytes;
      truncated ||= result.truncated;
    }
    return {
      change: { path, original_path: originalPath, change_type: type, before, after },
      content_bytes: contentBytes,
      content_truncated: truncated,
    };
  }

  private async getItemContent(repo: RepoScope, path: string, revision: string, remainingBytes: number): Promise<{ content: AzureDevOpsRevisionContent; bytes: number; truncated: boolean }> {
    if (remainingBytes <= 0) return { content: { revision, status: 'truncated' }, bytes: 0, truncated: true };
    const url = this.apiUrl(repo, ['items'], {
      path,
      includeContent: 'true',
      includeContentMetadata: 'true',
      'versionDescriptor.versionType': 'commit',
      'versionDescriptor.version': revision,
      'api-version': API_VERSION,
    });
    try {
      const data = asRecord(await this.getJson(url, Math.min(this.limits.max_json_response_bytes, remainingBytes + 20_000)));
      const metadata = asRecord(data?.contentMetadata);
      const content = stringValue(data?.content);
      const bytes = content ? Buffer.byteLength(content, 'utf8') : 0;
      if (metadata?.isBinary === true || metadata?.isImage === true) return { content: { revision, status: 'binary' }, bytes: 0, truncated: false };
      if (content === undefined) return { content: { revision, status: 'unavailable' }, bytes: 0, truncated: false };
      const cap = Math.min(this.limits.max_content_bytes_per_file, remainingBytes);
      if (bytes > cap) {
        return { content: { revision, status: 'truncated', content: truncateUtf8(content, cap) }, bytes: cap, truncated: true };
      }
      return { content: { revision, status: 'available', content }, bytes, truncated: false };
    } catch (error) {
      if (error instanceof AzureDevOpsAdapterError && error.code === 'not_found') {
        return { content: { revision, status: 'unavailable' }, bytes: 0, truncated: false };
      }
      if (error instanceof AzureDevOpsAdapterError && error.code === 'response_too_large') {
        return { content: { revision, status: 'truncated' }, bytes: remainingBytes, truncated: true };
      }
      throw error;
    }
  }

  private apiUrl(repo: RepoScope, suffix: string[], query: Record<string, string>): URL {
    if (!this.endpoint) throw new AzureDevOpsAdapterError('invalid_request', 'Azure DevOps endpoint configuration is unavailable.');
    const url = new URL(this.endpoint.href);
    const basePath = url.pathname.replace(/\/+$/, '');
    const route = [repo.project_id, '_apis', 'git', 'repositories', repo.repository, ...suffix].map(encodeURIComponent).join('/');
    url.pathname = `${basePath}/${route}`;
    url.search = new URLSearchParams(query).toString();
    url.hash = '';
    return url;
  }

  private organizationApiUrl(suffix: string[], query: Record<string, string>): URL {
    if (!this.endpoint) throw new AzureDevOpsAdapterError('invalid_request', 'Azure DevOps endpoint configuration is unavailable.');
    const url = new URL(this.endpoint.href);
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = `${basePath}/${suffix.map(encodeURIComponent).join('/')}`;
    url.search = new URLSearchParams(query).toString();
    url.hash = '';
    return url;
  }

  private webUrl(repo: RepoScope, id: number): string {
    if (!this.endpoint) return '';
    const url = new URL(this.endpoint.href);
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = `${basePath}/${[repo.project_id, '_git', repo.repository, 'pullrequest', String(id)].map(encodeURIComponent).join('/')}`;
    url.search = '';
    url.hash = '';
    return url.toString();
  }

  private workItemWebUrl(id: number): string {
    if (!this.endpoint) return '';
    const url = new URL(this.endpoint.href);
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = `${basePath}/_workitems/edit/${id}`;
    url.search = '';
    url.hash = '';
    return url.toString();
  }
}

export function formatAzureDevOpsPullRequestId(repo: RepoScope, id: number): string {
  return `ado:${Buffer.from(JSON.stringify({ project_id: repo.project_id, repository: repo.repository, id }), 'utf8').toString('base64url')}`;
}

export function parseAzureDevOpsPullRequestId(value: string): { repo: RepoScope; id: number } | undefined {
  if (!value.startsWith('ado:') || value.length > 1024) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(value.slice(4), 'base64url').toString('utf8')) as Record<string, unknown>;
    const projectId = stringValue(decoded.project_id);
    const repository = stringValue(decoded.repository);
    const id = numberValue(decoded.id);
    if (!projectId || !repository || !Number.isSafeInteger(id) || id < 1) return undefined;
    return { repo: { project_id: projectId, repository }, id };
  } catch {
    return undefined;
  }
}

function parseAzureDevOpsPullRequestArtifact(value: string): AzureDevOpsPullRequestArtifactReference | undefined {
  // Azure DevOps work-item links can escape the separators in the artifact payload.
  const prefix = /^vstfs:\/\/\/Git\/PullRequestId\//i.exec(value);
  if (!prefix) return undefined;
  const payload = value.slice(prefix[0].length).replace(/%2f/gi, '/');
  const match = /^([^/]+)\/([^/]+)\/([1-9][0-9]*)$/.exec(payload);
  if (!match) return undefined;
  try {
    const projectId = decodeURIComponent(match[1]!);
    const repositoryId = decodeURIComponent(match[2]!);
    const pullRequestId = Number(match[3]);
    if (![projectId, repositoryId].every(id => /^[\w-]+$/.test(id))) return undefined;
    if (!Number.isSafeInteger(pullRequestId) || pullRequestId < 1) return undefined;
    return { project_id: projectId, repository_id: repositoryId, pull_request_id: pullRequestId };
  } catch {
    return undefined;
  }
}

function identifierMatches(expected: string, candidates: readonly string[]): boolean {
  const normalized = expected.toLowerCase();
  return candidates.some(candidate => candidate.toLowerCase() === normalized);
}

function numericIdentifier(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function jiraKeyMentions(values: readonly string[]): string[] {
  const keys = new Set<string>();
  const pattern = /(^|[^A-Za-z0-9_])([A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*)(?![A-Za-z0-9_])/giu;
  for (const value of values) {
    for (const match of value.matchAll(pattern)) keys.add(match[2]!.toUpperCase());
    pattern.lastIndex = 0;
  }
  return [...keys];
}

async function mapConcurrent<T, R>(values: readonly T[], concurrency: number, mapper: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= values.length) return;
      results[index] = await mapper(values[index]!, index);
    }
  }));
  return results;
}

function makeRecord(raw: Record<string, unknown>, repo: RepoScope, id: number): PullRequestRecord {
  const merge = asRecord(raw.lastMergeCommit);
  const source = asRecord(raw.lastMergeSourceCommit);
  const target = asRecord(raw.lastMergeTargetCommit);
  const commits = recordArray(raw.commits);
  return {
    raw,
    repo,
    id,
    title: stringValue(raw.title) ?? '',
    description: stringValue(raw.description) ?? '',
    source_ref: stringValue(raw.sourceRefName) ?? '',
    target_ref: stringValue(raw.targetRefName) ?? '',
    status: stringValue(raw.status) ?? 'unknown',
    merge_status: stringValue(raw.mergeStatus) ?? '',
    merge_revision: stringValue(merge?.commitId),
    source_revision: stringValue(source?.commitId),
    target_revision: stringValue(target?.commitId),
    commit_ids: commits.map(commit => stringValue(commit.commitId)).filter((value): value is string => Boolean(value)),
    commit_messages: commits.map(commit => stringValue(commit.comment) ?? ''),
    matched_by: new Set(),
  };
}

function validateLimits(limits: AzureDevOpsLimits): void {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 10_000_000) {
      throw new AzureDevOpsAdapterError('invalid_request', `Azure DevOps adapter limit ${name} is invalid.`);
    }
  }
}

function normalizeJiraKey(value: string): string {
  const key = value.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,63}-[1-9]\d{0,11}$/.test(key)) {
    throw new AzureDevOpsAdapterError('invalid_request', 'A valid Jira issue key is required.');
  }
  return key;
}

function hasExactIdentifier(text: string, identifier: string): boolean {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'i').test(text);
}

function branchMatches(candidate: string, requested: string): boolean {
  const normalize = (value: string) => value.startsWith('refs/heads/') ? value : `refs/heads/${value}`;
  return normalize(candidate) === normalize(requested);
}

function boundedStrings(values: readonly string[] | undefined, max: number): string[] {
  return (values ?? []).slice(0, max).filter((value): value is string => typeof value === 'string' && value.length <= 2048);
}

function hasDroppedInputs(input: AzureDevOpsDiscoveryInput): boolean {
  return [input.explicit_pr_urls, input.branch_names, input.commit_ids].some(values =>
    (values?.length ?? 0) > 100 || (values ?? []).some(value => typeof value !== 'string' || value.length > 2048));
}

function recordKey(repo: RepoScope, id: number): string {
  return `${repo.project_id}\u0000${repo.repository}\u0000${id}`;
}

function sourceId(repo: RepoScope, id: number): string {
  const digest = createHash('sha256').update(`${repo.project_id}\n${repo.repository}\n${id}`).digest('hex');
  return `ado:${digest}`;
}

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, 'utf8');
  return new TextDecoder().decode(buffer.subarray(0, maxBytes));
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function recordArray(value: unknown): Record<string, unknown>[] {
  return arrayValue(value).map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw new ResponseLimitError();
  }
  if (!response.body?.getReader) {
    const body = await response.text();
    if (Buffer.byteLength(body) > maxBytes) throw new ResponseLimitError();
    return JSON.parse(body) as unknown;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ResponseLimitError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function failure(code: 'invalid_reference' | 'stale_revision', message: string): QaPortResult<never> {
  return { ok: false, error: { code, message, retryable: false, provider: 'pull_request' } };
}

function toQaFailure(error: unknown): NonNullable<Extract<QaPortResult<unknown>, { ok: false }>['error']> {
  if (error instanceof AzureDevOpsAdapterError) {
    const code = error.code === 'invalid_reference' ? 'invalid_reference'
      : error.code === 'not_found' ? 'not_found'
        : error.code === 'invalid_request' ? 'invalid_request'
          : error.code === 'timeout' || error.code === 'rate_limited' || error.retryable ? 'provider_unavailable'
            : 'provider_unavailable';
    return { code, message: error.message, retryable: error.retryable, provider: 'pull_request', retry_after_ms: error.retryAfterMs };
  }
  return { code: 'provider_unavailable', message: 'Azure DevOps could not complete the read request.', retryable: true, provider: 'pull_request' };
}
