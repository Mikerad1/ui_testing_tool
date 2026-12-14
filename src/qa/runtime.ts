import { forgeExecutionTarget, forgeExecutionScope, hasForgeExecutionApproval } from './forge-execution.js';
import { collectForgeReceipt, forgeRunScope, forgeAgentQuestions } from './forge-generation.js';
import { QA_TICKET_COMMENT_LIMIT, boundTicketDiscussion, type TicketDiscussion } from './ticket-comments.js';
import type { PlaywrightFollowupInput } from './playwright-followup.js';
import { GitHubQaReportPublisher, type GitHubPublicationArguments, type GitHubPublicationPreview } from './github-report-publisher.js';
import { GitHubProjectsReader, GitHubProjectsReadError, githubProjectRequirementId } from './providers/github-projects.js';
import type { GithubProjectRunSource } from './contracts/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, link, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeDiagnosticText, sanitizeDiagnosticUrl } from '../browser/diagnostics.js';
import { safePath, type Config } from '../config/config.js';
import { requiresAzureDevOpsWorkItemId } from '../config/qa.js';
import type { Store } from '../memory/store.js';
import { z } from 'zod';
import { AzureDevOpsAdapterError, AzureDevOpsPullRequestAdapter } from './providers/azure-devops.js';
import type { AzureDevOpsAlternative, AzureDevOpsPullRequest, AzureDevOpsWorkItemDiscoveryResult } from './providers/azure-devops.js';
import { GitHubPullRequestProvider, type GitHubPullRequestRecord } from './providers/github.js';
import { JiraRestAdapter, type JiraIssueResource } from './jira/rest.js';
import { LocalUmbKnowledgeRetrievalAdapter, type LocalUmbKnowledgeReader } from './retrieval.js';
import { LinkedContextRetriever, LinkedContextRetrievalPlanSchema, normalizeOrigin, type LinkedContextRetrievalPlan } from './linked-context.js';
import { LinkedContextRetrievalAdapter } from './linked-context-retrieval.js';
import { ChangedCodeRetrievalAdapter } from './changed-code-retrieval.js';
import { analyzeChangedCode, type ChangedCodeFileInput } from './changed-code.js';
import { ContextPackBuildResultSchema, conservativeContextPackTokenCounter, summarizeContextPackBuild, type ContextPackTokenCounter } from './context-pack-builder.js';
import { QaOrchestrator, QaPersistenceRunStore, type GenerationCoordinatorPort, type QaScheduler, type QaStageResponse, type TicketCollectionPort } from './orchestrator.js';
import { renderScenario } from './validation.js';
import { QaReportError, QaReportingService, buildQaReportPublicationSummary, type QaReportResultView } from './reporting.js';
import { JiraQaReportPublisher, QA_REPORT_PUBLICATION_OPERATION, QaReportPublicationError, type QaReportWriteAuthorization } from './jira-report-publisher.js';
import { XrayCloudPublisher } from './xray-cloud.js';
import { QaMcpError, qaMcpAuthorizationScopeHash, qaMcpFeedbackHash, type QaMcpOperationContext, type QaMcpWorkflowPort } from './mcp.js';
import {
  ConfidenceSchema,
  ContextPackSchema,
  CoverageReportSchema,
  DecisionSchema,
  ExecutionReferenceSchema,
  ExecutionHandoffManifestSchema,
  McpQaCancelRequestSchema,
  McpQaCancelResponseSchema,
  McpQaExecutionRecordRequestSchema,
  McpQaExecutionRecordResponseSchema,
  McpQaExecutionStartRequestSchema,
  McpQaExecutionStartResponseSchema,
  McpQaResultRequestSchema,
  McpQaResultResponseSchema,
  McpQaValidateRequestSchema,
  McpQaValidateResponseSchema,
  McpQaXrayCreateTestsRequestSchema,
  McpQaXrayCreateTestsResponseSchema,
  McpQaReviewRequestSchema,
  McpQaReviewResponseSchema,
  McpQaStartRequestSchema,
  normalizeQaJiraIssueSelection,
  McpQaStartResponseSchema,
  AzureDevOpsWorkItemIdSchema,
  McpQaStatusRequestSchema,
  McpQaStatusResponseSchema,
  McpCancelRequestSchema,
  McpCancelResponseSchema,
  McpResultRequestSchema,
  McpResultResponseSchema,
  McpStartRequestSchema,
  McpStartResponseSchema,
  McpStatusRequestSchema,
  McpStatusResponseSchema,
  QaRunRequestSchema,
  ScenarioSchema,
  type EvidenceChunk,
  type ExecutionReference,
  type McpQaCancelRequest,
  type McpQaCancelResponse,
  type McpQaExecutionRecordRequest,
  type McpQaExecutionRecordResponse,
  type McpQaExecutionStartRequest,
  type McpQaExecutionStartResponse,
  type McpQaResultRequest,
  type McpQaResultResponse,
  type McpQaValidateRequest,
  type McpQaValidateResponse,
  type McpQaXrayCreateTestsRequest,
  type McpQaXrayCreateTestsResponse,
  type McpQaReviewRequest,
  type McpQaReviewResponse,
  type McpQaStartRequest,
  type McpQaStartResponse,
  type McpQaStatusRequest,
  type McpQaStatusResponse,
  type QaChangedCodeAnalysis,
  type Decision,
  type ExecutionHandoffManifest,
  type QaProjectIdentity,
  type QaRetrievalWarning,
  type QaRunRequest,
  type RetrievalPort,
  type Scenario,
  type SourceRef,
} from './contracts/index.js';
import type { RequirementTextSource } from './requirements.js';

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_SCENARIO_PAGE = 5;
const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
const ExecutionReportItemSchema = z.object({
  scenario_id: z.string().regex(ID),
  status: z.enum(['passed', 'failed', 'blocked', 'not_run']),
  summary: z.string().max(500),
  evidence_refs: z.array(z.object({ run_id: z.string().regex(ID), evidence_id: z.string().regex(ID) }).strict()).max(25),
}).strict();

export class QaRuntimeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'QaRuntimeError';
  }
}

export type QaExecutionReportItem = {
  scenario_id: string;
  status: 'passed' | 'failed' | 'blocked' | 'not_run';
  summary: string;
  evidence_refs: Array<{ run_id: string; evidence_id: string }>;
};

/** QA-19 host handoff seam. This adapter prepares the approved manifest; it never runs a browser. */
export interface QaExecutionBridge {
  prepare(input: { manifest: ExecutionHandoffManifest; scenarios: readonly Scenario[] }): Promise<{ handoff_id: string }> | { handoff_id: string };
  report?(input: { project: QaProjectIdentity; run_id: string }): Promise<readonly QaExecutionReportItem[]> | readonly QaExecutionReportItem[];
}

export interface QaRuntimeScheduler extends QaScheduler {
  drain(): Promise<void>;
}

export class BackgroundQaScheduler implements QaRuntimeScheduler {
  readonly #pending: Array<{ runId: string; task: () => Promise<void> }> = [];
  readonly #idleWaiters: Array<() => void> = [];
  #active = 0;
  #scheduled = false;
  #accepting = true;

  constructor(private readonly concurrency = 2) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error('QA scheduler concurrency must be between 1 and 16');
  }

  enqueue(runId: string, task: () => Promise<void>): void {
    if (!this.#accepting) throw new QaRuntimeError('capacity_exceeded', 'QA scheduler is shutting down.');
    this.#pending.push({ runId, task });
    this.#schedule();
  }

  async drain(): Promise<void> {
    this.#accepting = false;
    if (this.#active === 0 && this.#pending.length === 0) return;
    await new Promise<void>(resolve => this.#idleWaiters.push(resolve));
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    setImmediate(() => {
      this.#scheduled = false;
      while (this.#active < this.concurrency && this.#pending.length > 0) {
        const next = this.#pending.shift()!;
        this.#active += 1;
        void next.task().catch(() => undefined).finally(() => {
          this.#active -= 1;
          this.#schedule();
          this.#notifyIdle();
        });
      }
      this.#notifyIdle();
    });
  }

  #notifyIdle(): void {
    if (this.#active || this.#pending.length) return;
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }
}

export type QaRuntimeOverrides = {
  fetch?: typeof globalThis.fetch;
  environment?: NodeJS.ProcessEnv;
  scheduler?: QaRuntimeScheduler;
  executionBridge?: QaExecutionBridge;
  collector?: TicketCollectionPort;
  generation?: GenerationCoordinatorPort;
  retrieval?: RetrievalPort;
  token_counter?: ContextPackTokenCounter;
  clock?: () => Date;
};

export type QaStartInput = {
  issue_key?: string;
  issue_keys?: string[];
  azure_devops_work_item_id?: number;
  environment_id: string;
  idempotency_key: string;
  requested_at: string;
  max_scenarios?: number;
  max_evidence_chunks?: number;
};

export type QaScenarioPageInput = {
  run_id: string;
  environment_id: string;
  scenario_ids: string[];
  cursor?: string;
  page_size?: number;
};

export type QaScenarioPage = {
  contract_version: 1;
  project: QaProjectIdentity;
  run_id: string;
  scenario_set_revision: string | null;
  scenarios: Scenario[];
  next_cursor?: string;
};

export type QaReviewInput = { run_id: string; environment_id: string; decision: Decision };

export type QaReviewOutput = {
  contract_version: 1;
  project: QaProjectIdentity;
  run_id: string;
  created: boolean;
  decision: Decision;
  handoff?: { handoff_id: string; scenario_ids: string[] };
};

export type QaExportOutput = {
  contract_version: 1;
  project: QaProjectIdentity;
  run_id: string;
  reused: boolean;
  feature_files: string[];
  coverage_file: string;
};

export type QaReportOutput = {
  contract_version: 1;
  project: QaProjectIdentity;
  run_id: string;
  scenarios: QaExecutionReportItem[];
};

export class QaProjectRuntime {
  readonly scheduler: QaRuntimeScheduler;
  readonly workflowPort: QaMcpWorkflowPort;
  readonly #orchestrator: QaOrchestrator;
  readonly #config: Config;
  readonly #store: Store;
  readonly #projectRoot: string;
  readonly #bridge?: QaExecutionBridge;
  readonly #reports: QaReportingService;
  readonly #reportPublisher?: JiraQaReportPublisher;
  readonly #githubReportPublisher?: GitHubQaReportPublisher;
  readonly #xrayPublisher?: XrayCloudPublisher;
  readonly #publicationAuthorizations = new Map<string, QaReportWriteAuthorization>();
  readonly #clock: () => Date;
  readonly #cancelRequests = new Map<string, { fingerprint: string; response: ReturnType<typeof McpCancelResponseSchema.parse> }>();

  constructor(input: { config: Config; store: Store; projectRoot: string; host_generated?: boolean }, overrides: QaRuntimeOverrides = {}) {
    if (!input.config.qa?.enabled) throw new Error('QA runtime can only be created for an enabled project.');
    this.#config = input.config;
    this.#store = input.store;
    this.#projectRoot = input.projectRoot;
    this.#bridge = overrides.executionBridge;
    this.#clock = overrides.clock ?? (() => new Date());
    this.scheduler = overrides.scheduler ?? new BackgroundQaScheduler(Math.min(input.config.qa.limits.max_active_runs, 8));
    const environment = overrides.environment ?? process.env;
    const jiraProvider = input.config.qa.sources?.providers.find(provider => provider.id === 'jira');
    const jira = jiraProvider ? new JiraRestAdapter(jiraProvider, { fetcher: overrides.fetch, environment }) : undefined;
    const ado = input.config.qa.sources?.allowed_providers.includes('azure_devops')
      ? new AzureDevOpsPullRequestAdapter({ config: input.config, env: environment, fetch: overrides.fetch })
      : undefined;
    const githubConfig = input.config.qa.sources?.providers.find(provider => provider.id === 'github');
    const github = input.config.qa.sources?.project_repository_mappings.length && input.config.qa.sources.allowed_providers.includes('github') && githubConfig?.id === 'github'
      ? new GitHubPullRequestProvider({
        endpoint: githubConfig.endpoint,
        project_repository_mappings: input.config.qa.sources.project_repository_mappings,
        project: { project_id: input.config.project.id, environment_id: input.store.memoryEnvironment },
        ...(githubConfig.credential_env && environment[githubConfig.credential_env] ? { token: environment[githubConfig.credential_env] } : {}),
        fetcher: overrides.fetch,
      })
      : undefined;
    const board = input.config.qa.github_projects;
    const boardToken = githubConfig?.credential_env ? environment[githubConfig.credential_env] : undefined;
    const boardReader = board ? new GitHubProjectsReader(board, boardToken, overrides.fetch) : undefined;
    if (board) {
      const candidate = board.report_credential_env ? environment[board.report_credential_env] : undefined;
      const readCredentials = (input.config.qa.sources?.providers ?? []).map(provider => provider.credential_env ? environment[provider.credential_env] : undefined);
      const token = candidate && /^\S+$/.test(candidate) && !readCredentials.includes(candidate) ? candidate : undefined;
      this.#githubReportPublisher = new GitHubQaReportPublisher({
        data: input.store.qa,
        board,
        token,
        fetcher: overrides.fetch,
        knownSecrets: [candidate, environment.JIRA_EMAIL, ...readCredentials].filter((value): value is string => Boolean(value)),
      });
    }
    const boardPrs = board ? new GitHubPullRequestProvider({
      endpoint: 'https://api.github.com',
      project_repository_mappings: [{ project_id: 'GITHUB-PROJECTS', repositories: board.repositories.map(repository => ({
        provider: 'github', project_id: repository.split('/')[0]!, repository: repository.split('/')[1]!,
      })) }],
      project: { project_id: input.config.project.id, environment_id: input.store.memoryEnvironment },
      ...(boardToken && !/[\r\n]/.test(boardToken) ? { token: boardToken } : {}),
      fetcher: overrides.fetch,
    }) : undefined;
    const jiraCollector = jira ? new JiraConfiguredPullRequestCollector({ config: input.config, jira, ado, github: github || undefined }) : undefined;
    const collector = { collect: (request: Parameters<TicketCollectionPort['collect']>[0]) => {
      if (request.request.forge_connector_id) {
        const scope = request.run_id ? forgeRunScope(input.store.qa.getRun(request.project, request.run_id)) : undefined;
        return Promise.resolve(collectForgeReceipt(scope ? input.store.qa.getForgeContext(scope) : null));
      }
      if (overrides.collector) return overrides.collector.collect(request);
      if (request.request.github_project_issue && boardReader && boardPrs) return collectGitHubProjectIssue(request, boardReader, boardPrs);
      if (!request.request.github_project_issue && jiraCollector) return jiraCollector.collect(request);
      return Promise.resolve(failedCollection('missing_source', 'The selected QA ticket provider is not configured.'));
    } };
    const jiraOrigin = jiraProvider ? normalizeOrigin(jiraProvider.endpoint) : undefined;
    const localKnowledge = new LocalUmbKnowledgeRetrievalAdapter(input.store as unknown as LocalUmbKnowledgeReader, { include_unverified_yaml: input.config.memory.trust_yaml_seeds === true });
    const linked = new LinkedContextRetrievalAdapter(localKnowledge, new LinkedContextRetriever({
      jira: {
        async readIssue(request) {
          if (!jira || !jiraOrigin || normalizeOrigin(request.origin) !== jiraOrigin || !ISSUE_KEY.test(request.locator)
            || request.locator.slice(0, request.locator.lastIndexOf('-')).toLowerCase() !== request.project_key.toLowerCase()) {
            return { ok: false as const, code: 'not_found' as const };
          }
          try {
            const issue = await jira.getIssueResource(request.locator);
            if (issue.source_ref.source_id !== request.source_ref.source_id || issue.source_ref.revision !== request.source_ref.revision) {
              return { ok: false as const, code: 'not_found' as const };
            }
            return { ok: true as const, value: {
              revision: issue.source_ref.revision,
              content: [issue.summary, issue.description?.text, ...issue.acceptance_criteria_fields.map(field => field.value?.text)]
                .filter((value): value is string => Boolean(value)).join('\n\n').slice(0, 20_000),
            } };
          } catch {
            return { ok: false as const, code: 'provider_unavailable' as const };
          }
        },
      },
      confluence: { async readPage() { return { ok: false as const, code: 'provider_unavailable' as const }; } },
    }));
    const retrieval = overrides.retrieval ?? new ChangedCodeRetrievalAdapter(linked, 100);
    const tokenCounter = overrides.token_counter ?? conservativeContextPackTokenCounter;
    if (input.config.qa.model) process.stderr.write('Warning: qa.model is deprecated and ignored; BDD scenarios are generated by the calling agent.\n');
    const generation: GenerationCoordinatorPort = overrides.generation ?? {
      async generate() {
        return { ok: false as const, error: { code: 'provider_failure' as const, stage: 'generation' as const, message: 'Server-side scenario generation is disabled; submit host-generated scenarios with qa_validate.', retryable: false } };
      },
    };
    this.#orchestrator = new QaOrchestrator({
      store: new QaPersistenceRunStore(input.store.qa),
      collector,
      retrieval,
      generation,
      scheduler: this.scheduler,
      clock: this.#clock,
      total_deadline_ms: input.config.qa.limits.per_run_deadline_ms,
      context_pack_limits: {
        max_context_tokens: input.config.qa.limits.max_context_tokens,
        reserved_output_tokens: input.config.qa.limits.reserved_output_tokens,
        max_input_tokens_per_run: input.config.qa.limits.max_input_tokens_per_run,
      },
      token_counter: tokenCounter,
      host_generated: input.host_generated === true,
    });
    this.#reports = new QaReportingService({
      data: input.store.qa,
      project_root: input.projectRoot,
      artifact_directory: input.config.artifacts?.directory,
      limits: {
        max_file_bytes: input.config.artifacts?.max_file_bytes,
        max_total_bytes: input.config.artifacts?.max_total_bytes,
        max_result_page_bytes: input.config.qa.limits.max_result_page_bytes,
      },
      known_secrets: [environment.JIRA_EMAIL, ...(input.config.qa.sources?.providers ?? []).map(provider => provider.credential_env ? environment[provider.credential_env] : undefined)].filter((secret): secret is string => Boolean(secret)),
    });
    if (jiraProvider) this.#reportPublisher = new JiraQaReportPublisher({
      provider: jiraProvider,
      authorization: { consume: async request => {
        const authorization = this.#publicationAuthorizations.get(request.authorization_id);
        if (!authorization) return false;
        const matches = authorization.issue_key === request.issue_key && authorization.site === request.site
          && authorization.operation === request.operation && request.project.project_id === input.config.project.id
          && request.project.environment_id === input.store.memoryEnvironment;
        this.#publicationAuthorizations.delete(request.authorization_id);
        return matches;
      } },
      fetcher: overrides.fetch,
      environment,
      known_secrets: [environment.JIRA_EMAIL, jiraProvider.credential_env ? environment[jiraProvider.credential_env] : undefined].filter((secret): secret is string => Boolean(secret)),
      now: this.#clock,
    });
    const xrayConfig = input.config.qa.xray;
    if (xrayConfig?.enabled && jiraProvider) this.#xrayPublisher = new XrayCloudPublisher({
      endpoint: xrayConfig.endpoint,
      jira_endpoint: jiraProvider.endpoint,
      ...(environment.JIRA_EMAIL ? { jira_email: environment.JIRA_EMAIL } : {}),
      ...((environment[jiraProvider.credential_env ?? 'JIRA_API_TOKEN']) ? { jira_token: environment[jiraProvider.credential_env ?? 'JIRA_API_TOKEN'] } : {}),
      ...(xrayConfig.client_id_env && environment[xrayConfig.client_id_env] ? { client_id: environment[xrayConfig.client_id_env] } : {}),
      ...(xrayConfig.api_key_env && environment[xrayConfig.api_key_env] ? { api_key: environment[xrayConfig.api_key_env] } : {}),
      fetcher: overrides.fetch,
    });
    // A process restart must make an interrupted host handoff visible and non-replayable.
    input.store.qa.recoverInterrupted({ project_id: input.config.project.id, environment_id: input.store.memoryEnvironment });
    this.workflowPort = {
      start: (request, context) => this.#mcpStart(request, context),
      status: (request, context) => this.#mcpStatus(request, context),
      refreshContext: async ({ request_id, ...request }, context) => {
        try {
          const parsed = McpQaStatusRequestSchema.parse(request);
          this.#orchestrator.refreshContext(this.#assertMcpProject(parsed.project), parsed.run_id, request_id);
          return await this.#mcpStatus(parsed, context);
        } catch (error) { throw toQaMcpError(error); }
      },
      result: (request, context) => this.#mcpResult(request, context),
      validate: (request, context) => this.#mcpValidate(request, context),
      cancel: (request, context) => this.#mcpCancel(request, context),
      review: (request, context) => this.#mcpReview(request, context),
      executionStart: (request, context) => this.#mcpExecutionStart(request, context),
      executionRecord: (request, context) => this.#mcpExecutionRecord(request, context),
      createXrayTests: (request, context) => this.#mcpXrayCreateTests(request, context),
    };
  }

  async #mcpStart(input: McpQaStartRequest, _context: QaMcpOperationContext): Promise<McpQaStartResponse> {
    try {
      const request = McpQaStartRequestSchema.parse(input);
      const project = this.#assertMcpProject(request.project);
      const requestId = request.request_id ?? randomUUID();
      if (request.github_issue) {
        const board = this.#config.qa?.github_projects, repository = request.github_issue.repository.toLowerCase();
        if (!board || !board.repositories.some(repo => repo.toLowerCase() === repository)) {
          throw new QaMcpError('invalid_request', 'Select an issue repository from the configured GitHub Projects allowlist.');
        }
        const source: GithubProjectRunSource = {
          repository, number: request.github_issue.number, board_owner: board.owner.toLowerCase(),
          board_number: board.number, board_owner_type: board.owner_type,
        };
        const prior = this.#store.qa.getRunByIdempotencyKey(project, requestId);
        if (prior) {
          const previous = prior.request.github_project_issue;
          if (!previous || Object.keys(source).some(key => source[key as keyof GithubProjectRunSource] !== previous[key as keyof GithubProjectRunSource])) {
            throw new QaMcpError('conflict', 'QA start request ID was already used with a different source or project board.');
          }
          const snapshot = this.#orchestrator.resumeRecovered(project, prior.run_id);
          return McpQaStartResponseSchema.parse({ contract_version: 1, project, run_id: prior.run_id, lifecycle: snapshot.lifecycle, created: false, summary: snapshot.summary.slice(0, 500) });
        }
        const accepted = this.#orchestrator.start(QaRunRequestSchema.parse({
          contract_version: 1, project, requirement_ids: [githubProjectRequirementId(source)],
          github_project_issue: source, source_refs: [], requested_by: 'umb-mcp',
          requested_at: this.#clock().toISOString(), idempotency_key: requestId,
          limits: { max_scenarios: 50, max_evidence_chunks: 100 },
        }));
        const snapshot = this.#orchestrator.status(project, accepted.run_id);
        return McpQaStartResponseSchema.parse({ contract_version: 1, project, run_id: accepted.run_id, lifecycle: accepted.lifecycle, created: accepted.created, summary: snapshot.summary.slice(0, 500) });
      }
      if (!this.#config.qa?.sources?.allowed_providers.includes('jira')) throw new QaMcpError('invalid_request', 'This QA project uses GitHub Projects. Supply github_issue.');
      const issueKeys = normalizeQaJiraIssueSelection(request)!;
      requireAzureDevOpsWorkItemId(this.#config, issueKeys[0]!, request.azure_devops_work_item_id);
      const prior = this.#store.qa.getRunByIdempotencyKey(project, requestId);
      if (prior) {
        if (prior.request.github_project_issue || JSON.stringify(prior.request.requirement_ids) !== JSON.stringify(issueKeys)
          || Boolean(prior.request.explicit_jira_selection) !== (request.issue_keys !== undefined)
          || prior.request.azure_devops_work_item_id !== request.azure_devops_work_item_id) {
          throw new QaMcpError('conflict', 'QA start request ID was already used with a different Jira selection or Azure DevOps work item.');
        }
        const snapshot = this.#orchestrator.resumeRecovered(project, prior.run_id);
        return McpQaStartResponseSchema.parse({ contract_version: 1, project, run_id: prior.run_id, lifecycle: snapshot.lifecycle, created: false, summary: snapshot.summary.slice(0, 500) });
      }
      const accepted = this.start({
        ...(request.issue_keys === undefined ? { issue_key: issueKeys[0]! } : { issue_keys: issueKeys }),
        ...(request.azure_devops_work_item_id === undefined ? {} : { azure_devops_work_item_id: request.azure_devops_work_item_id }),
        environment_id: project.environment_id,
        idempotency_key: requestId,
        requested_at: this.#clock().toISOString(),
      }, 'umb-mcp');
      return McpQaStartResponseSchema.parse({ contract_version: 1, project, run_id: accepted.run_id, lifecycle: accepted.lifecycle, created: accepted.created, summary: this.#orchestrator.status(project, accepted.run_id).summary.slice(0, 500) });
    } catch (error) { throw toQaMcpError(error); }
  }

  async #mcpStatus(input: McpQaStatusRequest, _context: QaMcpOperationContext): Promise<McpQaStatusResponse> {
    try {
      const request = McpQaStatusRequestSchema.parse(input);
      const snapshot = this.#orchestrator.status(this.#assertMcpProject(request.project), request.run_id);
      const progress = snapshot.progress;
      const stageValues = new Set(['queued', 'collection', 'requirements', 'context_pack', 'generation', 'validation', 'review', 'execution']);
      const stage = typeof progress.stage === 'string' && stageValues.has(progress.stage)
        ? progress.stage as 'queued' | 'collection' | 'requirements' | 'context_pack' | 'generation' | 'validation' | 'review' | 'execution'
        : snapshot.lifecycle.execution_status !== 'not_started' ? 'execution' : snapshot.lifecycle.generation_status === 'awaiting_review' || snapshot.lifecycle.generation_status === 'approved_for_execution' ? 'review' : 'queued';
      const completed = boundedInteger(progress.completed, 0, 1000);
      const total = boundedInteger(progress.total, 0, 1000);
      const failureCode = isRecord(snapshot.failure) && typeof snapshot.failure.code === 'string' ? snapshot.failure.code : undefined;
      const blocker = mapBlockerCode(failureCode);
      const contextStage = this.#store.qa.readStageResult(snapshot.project, request.run_id, 'context_pack');
      let forge_execution: 'awaiting_review' | 'needs_approval' | 'approved' | 'in_progress' | 'finished' | undefined;
      if (forgeRunScope(snapshot)) {
        const report = this.#store.qa.getReportSnapshot(snapshot.project, request.run_id);
        const last = report.execution_attempts.at(-1);
        const decision = report.latest_decision;
        const target = forgeExecutionTarget(this.#config, snapshot.project);
        const next = (last?.attempt_number ?? 0) + 1;
        forge_execution = last?.status === 'claimed' ? 'in_progress'
          : last?.status === 'completed' || snapshot.cancel_requested ? 'finished'
          : decision?.decision !== 'approve_and_execute' ? 'awaiting_review'
          : target && hasForgeExecutionApproval(snapshot.progress, forgeExecutionScope(snapshot.project, request.run_id, decision, target.hash, next),
              target.hash, next, this.#clock().toISOString()) ? 'approved' : 'needs_approval';
      }
      return McpQaStatusResponseSchema.parse({
        contract_version: 1,
        project: snapshot.project,
        run_id: snapshot.run_id,
        ...(contextStage ? { context_revision: contextStage.payload_hash } : {}),
        ...(forge_execution ? { forge_execution } : {}),
        lifecycle: snapshot.lifecycle,
        updated_at: snapshot.updated_at,
        stage,
        counts: { completed: Math.min(completed, total || completed), total },
        blocker_codes: blocker ? [blocker] : [],
        summary: snapshot.summary.slice(0, 500),
      });
    } catch (error) { throw toQaMcpError(error); }
  }

  async #mcpResult(input: McpQaResultRequest, context: QaMcpOperationContext): Promise<McpQaResultResponse> {
    try {
      const request = McpQaResultRequestSchema.parse(input);
      const project = this.#assertMcpProject(request.project);
      if (request.section === 'evidence' && !context.host_authorization?.evidence_read_authorized) {
        throw new QaMcpError('unauthorized', 'Evidence excerpts require explicit trusted-host authorization.');
      }
      if (request.section === 'evidence') {
        const scopeHash = qaMcpAuthorizationScopeHash({ project, session_id: context.session_id, run_id: request.run_id, action: 'evidence_read', evidence: { cursor: request.cursor, limit: request.limit } });
        if (context.host_authorization?.evidence_read_scope_hash !== scopeHash) throw new QaMcpError('unauthorized', 'Evidence authorization does not match this exact page request.');
      }
      const draft = this.#orchestrator.getDraftResult(project, request.run_id);
      const runSnapshot = this.#orchestrator.status(project, request.run_id);
      const report = this.#store.qa.getReportSnapshot(project, request.run_id);
      const contextStage = this.#store.qa.readStageResult(project, request.run_id, 'context_pack');
      const contextBuild = ContextPackBuildResultSchema.safeParse(contextStage?.payload);
      if (request.section === 'context') {
        if (!context.host_authorization?.context_read_authorized) throw new QaMcpError('unauthorized', 'QA source context requires explicit trusted-host authorization.');
        if (!contextStage || !request.context_revision || contextStage.payload_hash !== request.context_revision) throw new QaMcpError('stale_revision', 'Requested QA context revision is stale.');
        const scopeHash = qaMcpAuthorizationScopeHash({ project, session_id: context.session_id, run_id: request.run_id, action: 'context_read', context: { context_revision: request.context_revision } });
        if (context.host_authorization.context_read_scope_hash !== scopeHash) throw new QaMcpError('unauthorized', 'Context authorization does not match this exact run and revision.');
        if (!contextBuild.success) throw new QaMcpError('invalid_state', 'Bounded QA context is unavailable for this run.');
      }
      const cursorRevision = request.section === 'context' ? contextStage?.payload_hash : undefined;
      const offset = this.#decodeCursor(request.cursor, project, request.run_id, cursorRevision);
      const limit = Math.min(request.limit, context.max_page_size, this.#config.qa!.limits.max_result_page_size, 25);
      const coverage = {
        total_requirements: draft.coverage.total_requirements,
        covered_count: draft.coverage.covered_requirement_ids.length,
        uncovered_count: draft.coverage.uncovered_requirement_ids.length,
        coverage_percent: draft.coverage.coverage_percent,
      };
      const contextSourceRefs = contextBuild.success ? contextBuild.data.batches.flatMap(batch => batch.context.source_refs) : [];
      const references = this.#mcpReferences(project, request.run_id, draft.scenarios, [...report.run.request.source_refs, ...contextSourceRefs]);
      const latest = report.execution_attempts.at(-1);
      const executionResults = latest?.results ?? [];
      const executionStatus = latest ? latest.status === 'claimed' ? 'executing' : latest.status === 'interrupted' || latest.status === 'reconciled_retry' ? 'blocked' : latest.status : 'not_started';
      const selected = new Set(report.latest_decision?.decision === 'approve_and_execute' ? report.latest_decision.selected_scenario_ids : []);
      const recordedIds = new Set(executionResults.map(item => item.scenario_id));
      const execution = {
        status: executionStatus as 'not_started' | 'claimed' | 'executing' | 'completed' | 'partial' | 'blocked' | 'cancelled',
        ...(latest ? { execution_id: latest.attempt_id } : {}),
        passed: executionResults.filter(item => item.outcome === 'passed').length,
        failed: executionResults.filter(item => item.outcome === 'failed').length,
        blocked: executionResults.filter(item => item.outcome === 'blocked').length,
        not_run: executionResults.filter(item => item.outcome === 'not_run').length + Math.max(0, selected.size - recordedIds.size),
        summary: latest?.summary?.slice(0, 500) ?? 'No approved execution results have been recorded.',
      };
      const diagnosticQuestions = (draft.failure as { diagnostics?: Array<{ kind?: string; message?: string }> } | undefined)?.diagnostics
        ?.filter((item): item is { kind: string; message: string } => item.kind === 'question' && typeof item.message === 'string').map(item => item.message.slice(0, 500)).slice(0, 50) ?? [];
      const resultSummary = {
        summary: draft.summary.slice(0, 500),
        scenario_count: draft.scenarios.length,
        scenario_preview: draft.scenarios.slice(0, 5).map(scenario => ({ scenario_id: scenario.scenario_id, revision: scenario.revision, title: scenario.title.slice(0, 300), summary: scenario.description.slice(0, 300), confidence: scenario.confidence })),
        coverage,
        ...(Object.keys(runSnapshot.token_usage).length ? { token_usage: Object.fromEntries(Object.entries(runSnapshot.token_usage).slice(0, 50)) } : {}),
        ...(contextBuild.success ? { context_budget: summarizeContextPackBuild(contextBuild.data, 5) } : {}),
        unresolved_questions: diagnosticQuestions,
        references,
        ...(report.latest_decision ? { review: {
          decision: report.latest_decision.decision,
          scenario_set_revision: report.latest_decision.scenario_set_revision,
          selected_count: report.latest_decision.selected_scenario_ids.length,
          feedback_count: report.latest_decision.feedback.length,
          decided_at: report.latest_decision.decided_at,
        } } : {}),
        execution,
      };
      const base = { contract_version: 1 as const, project, run_id: request.run_id, result: resultSummary, ...(contextStage ? { context_revision: contextStage.payload_hash } : {}) };
      if (request.section === 'summary') return McpQaResultResponseSchema.parse({ ...base, section: 'summary' });
      if (request.section === 'scenarios') {
        const scenarios = draft.scenarios.slice(offset, offset + limit).map(scenario => scenarioSummary(scenario));
        const next = offset + scenarios.length < draft.scenarios.length ? this.#encodeCursor(project, request.run_id, offset + scenarios.length) : undefined;
        return McpQaResultResponseSchema.parse({ ...base, section: 'scenarios', scenarios, ...(next ? { next_cursor: next } : {}) });
      }
      if (request.section === 'scenario_details') {
        const page = this.scenarioPage({ run_id: request.run_id, environment_id: project.environment_id, scenario_ids: draft.scenarios.map(item => item.scenario_id), cursor: request.cursor, page_size: Math.min(limit, MAX_SCENARIO_PAGE) });
        if (!page.scenarios.length) throw new QaMcpError('not_found', 'No QA scenarios are available on this page.');
        return McpQaResultResponseSchema.parse({ ...base, section: 'scenario_details', scenario_set_revision: page.scenario_set_revision!, scenario_details: page.scenarios, ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}) });
      }
      if (request.section === 'evidence') {
        const build = contextBuild;
        const contextPack = ContextPackSchema.safeParse(contextStage?.payload);
        const items = build.success ? build.data.batches.flatMap(batch => batch.context.evidence)
          : contextPack.success ? contextPack.data.evidence : [];
        const evidence = items.slice(offset, offset + limit).filter(chunk => chunk.content.length > 0).map(chunk => ({
          evidence_ref: { reference_id: chunk.evidence_id, kind: 'evidence' as const, label: evidenceLabel(chunk), revision: chunk.source_ref.revision },
          excerpt: chunk.content.slice(0, 2_000),
          confidence: chunk.confidence,
        }));
        const next = offset + evidence.length < items.length ? this.#encodeCursor(project, request.run_id, offset + evidence.length) : undefined;
        return McpQaResultResponseSchema.parse({ ...base, section: 'evidence', evidence, ...(next ? { next_cursor: next } : {}) });
      }
      if (request.section === 'context') {
        const build = contextBuild.data!;
        const batch = build.batches[offset];
        if (!batch) throw new QaMcpError('not_found', 'No QA context batches remain on this page.');
        const contextBatch = { batch_id: `qa-batch-${batch.batch_index}`, index: batch.batch_index, total: build.batches.length, requirement_ids: batch.context.requirements.map(item => item.requirement_id), context: batch.context };
        const next = offset + 1 < build.batches.length ? this.#encodeCursor(project, request.run_id, offset + 1, cursorRevision) : undefined;
        const decision = report.latest_decision;
        const notes = runSnapshot.request.forge_connector_id && offset === 0 ? {
          clarifications: forgeAgentQuestions(runSnapshot, contextStage!.payload_hash).flatMap(q => q.answer
            ? [{ question: q.text, answer: q.answer }] : []),
          feedback: decision?.decision === 'request_changes' ? decision.feedback.slice(0, 5).map(item => ({
            ...item, comment: item.comment.slice(0, 500),
          })) : [],
        } : undefined;
        return McpQaResultResponseSchema.parse({ ...base, section: 'context', context_revision: contextStage!.payload_hash,
          context_batches: [contextBatch], ...(notes ? { forge_review_notes: notes } : {}), ...(next ? { next_cursor: next } : {}) });
      }
      const attempt = report.execution_attempts.at(-1);
      if (!report.latest_decision || report.latest_decision.decision !== 'approve_and_execute' || !attempt || !['claimed', 'completed', 'partial', 'blocked', 'cancelled'].includes(attempt.status)) {
        throw new QaMcpError('invalid_state', 'An approved execution handoff has not been claimed.');
      }
      const approved = report.latest_decision.selected_scenario_ids;
      const page = this.scenarioPage({ run_id: request.run_id, environment_id: project.environment_id, scenario_ids: approved, cursor: request.cursor, page_size: Math.min(limit, MAX_SCENARIO_PAGE) });
      const localReferences = this.#store.qa.listValidatedReferences(project, request.run_id).slice(0, 100).map(reference => opaqueExecutionReference(reference));
      return McpQaResultResponseSchema.parse({ ...base, section: 'execution_handoff', handoff_scenarios: page.scenarios, local_references: localReferences, ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}) });
    } catch (error) { throw toQaMcpError(error); }
  }

  async #mcpValidate(input: McpQaValidateRequest, _context: QaMcpOperationContext): Promise<McpQaValidateResponse> {
    try {
      const request = McpQaValidateRequestSchema.parse(input);
      const project = this.#assertMcpProject(request.project);
      let result: ReturnType<QaOrchestrator['validateHostScenarios']>;
      try {
        result = this.#orchestrator.validateHostScenarios({
          project,
          run_id: request.run_id,
          context_revision: request.context_revision,
          scenario_set_revision: request.scenario_set_revision,
          scenarios: request.scenarios,
          ...(request.token_usage ? { token_usage: request.token_usage } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'QA scenarios could not be validated.';
        const code = /stale|already used/i.test(message) ? 'stale_revision' : /different project|environment/i.test(message) ? 'environment_mismatch' : /not accepting/i.test(message) ? 'invalid_state' : 'invalid_request';
        throw new QaMcpError(code, message);
      }
      return McpQaValidateResponseSchema.parse({
        contract_version: 1,
        project,
        run_id: request.run_id,
        context_revision: request.context_revision,
        valid: result.valid,
        ...(result.scenario_set_revision ? { scenario_set_revision: result.scenario_set_revision } : {}),
        ...(result.coverage ? { coverage: result.coverage } : {}),
        diagnostics: result.diagnostics.slice(0, 100),
      });
    } catch (error) { throw toQaMcpError(error); }
  }

  async #mcpCancel(input: McpQaCancelRequest, context: QaMcpOperationContext): Promise<McpQaCancelResponse> {
    try {
      const request = McpQaCancelRequestSchema.parse(input);
      const project = this.#assertMcpProject(request.project);
      const current = this.#orchestrator.status(project, request.run_id);
      if (current.lifecycle.execution_status === 'executing') {
        const latest = this.#store.qa.getReportSnapshot(project, request.run_id).execution_attempts.at(-1);
        if (latest?.status === 'claimed') {
          try { this.#store.qa.finishExecution(project, request.run_id, latest.attempt_id, context.session_id, 'cancelled', 'QA execution cancellation was requested.'); }
          catch { /* A different live host session owns this attempt; never take it over. */ }
        }
        const snapshot = this.#orchestrator.status(project, request.run_id);
        const stopped = snapshot.lifecycle.execution_status === 'cancelled';
        return McpQaCancelResponseSchema.parse({ contract_version: 1, project, run_id: request.run_id, lifecycle: snapshot.lifecycle, accepted: true, stop_requested: !stopped, summary: stopped ? 'QA execution was cancelled.' : 'Cooperative execution stop requested.' });
      }
      const snapshot = this.#orchestrator.cancel(project, request.run_id, 'QA run cancellation was requested.');
      return McpQaCancelResponseSchema.parse({ contract_version: 1, project, run_id: request.run_id, lifecycle: snapshot.lifecycle, accepted: snapshot.lifecycle.generation_status === 'cancelled' || snapshot.cancel_requested, stop_requested: false, summary: snapshot.summary.slice(0, 500) });
    } catch (error) { throw toQaMcpError(error); }
  }

  async #mcpReview(input: McpQaReviewRequest, context: QaMcpOperationContext): Promise<McpQaReviewResponse> {
    try {
      const request = McpQaReviewRequestSchema.parse(input);
      const project = this.#assertMcpProject(request.project);
      const host = context.host_authorization;
      if (!host?.review_authorized) throw new QaMcpError('unauthorized', 'Review requires trusted-host authorization.');
      const reviewScope = qaMcpAuthorizationScopeHash({
        project, session_id: context.session_id, run_id: request.run_id, action: 'review',
        review: { decision: request.decision, revision: request.revision, scenario_ids: request.scenario_ids ?? [], feedback_sha256: qaMcpFeedbackHash(request.feedback), feedback_count: request.feedback?.length ?? 0 },
      });
      if (host.review_authorization_scope_hash !== reviewScope) throw new QaMcpError('unauthorized', 'Review authorization does not match this exact decision, revision, and scenario selection.');
      if (request.decision === 'approve_and_execute' && (!host.execution_authorization || host.execution_authorization.source !== 'authenticated_host' || host.execution_authorization.explicit_human_approval !== true)) {
        throw new QaMcpError('unauthorized', 'Execution approval requires an authenticated host assertion of explicit human approval.');
      }
      if (request.decision === 'approve_and_execute' && host.execution_authorization?.scope_hash !== reviewScope) throw new QaMcpError('unauthorized', 'Execution approval is not bound to this exact decision scope.');
      const draft = this.#orchestrator.getDraftResult(project, request.run_id);
      const revision = this.#orchestrator.status(project, request.run_id).scenario_set_revision;
      const priorDecision = this.#store.qa.getDecisionByIdempotencyKey(project, request.run_id, request.request_id);
      const selectedIds = request.scenario_ids ?? (request.decision === 'request_changes'
        ? request.feedback!.map(item => item.scenario_id)
        : priorDecision?.selected_scenario_ids ?? draft.scenarios.map(item => item.scenario_id));
      if (priorDecision) {
        const sameSelection = priorDecision.selected_scenario_ids.length === selectedIds.length
          && priorDecision.selected_scenario_ids.every((id, index) => id === selectedIds[index]);
        const incomingFeedback = request.feedback ?? [];
        const sameFeedback = priorDecision.feedback.length === incomingFeedback.length
          && priorDecision.feedback.every((item, index) => item.scenario_id === incomingFeedback[index]?.scenario_id
            && item.requirement_id === incomingFeedback[index]?.requirement_id && item.comment === incomingFeedback[index]?.comment);
        if (priorDecision.decision !== request.decision || priorDecision.scenario_set_revision !== request.revision || !sameSelection || !sameFeedback) {
          throw new QaMcpError('conflict', 'QA review request ID was already used for a different decision.');
        }
        const snapshot = this.#orchestrator.status(project, request.run_id);
        return McpQaReviewResponseSchema.parse({
          contract_version: 1,
          project,
          run_id: request.run_id,
          lifecycle: snapshot.lifecycle,
          created: false,
          review: { decision: priorDecision.decision, scenario_set_revision: priorDecision.scenario_set_revision, selected_count: priorDecision.selected_scenario_ids.length, feedback_count: priorDecision.feedback.length, decided_at: priorDecision.decided_at },
          summary: snapshot.summary.slice(0, 500),
        });
      }
      if (!revision || revision !== request.revision) throw new QaMcpError('stale_revision', 'Review references a stale scenario-set revision.');
      const now = this.#clock().toISOString();
      const decision = DecisionSchema.parse({
        decision_id: `mcp-${createHash('sha256').update(`${project.project_id}\u0000${project.environment_id}\u0000${request.run_id}\u0000${request.request_id}`).digest('hex').slice(0, 48)}`, project, generation_run_id: request.run_id, scenario_set_revision: revision,
        scenario_revisions: draft.scenarios.map(scenario => ({ scenario_id: scenario.scenario_id, revision: scenario.revision, content_hash: scenario.content_hash })),
        selected_scenario_ids: selectedIds,
        decision: request.decision,
        feedback: request.feedback ?? [],
        rationale: request.feedback?.map(item => item.comment).join('\n').slice(0, 5_000) || (request.decision === 'approve_and_execute' ? 'Approved by trusted host for execution.' : request.decision === 'reject' ? 'Rejected by reviewer.' : 'Changes requested.'),
        confidence: 1,
        provenance: { method: 'human_authored', recorded_at: now, source_refs: draft.scenarios.flatMap(scenario => scenario.source_refs).slice(0, 100) },
        idempotency_key: request.request_id,
        decided_at: request.decision === 'approve_and_execute' ? host.execution_authorization!.authorized_at : now,
        ...(request.decision === 'approve_and_execute' ? { host_authorization: host.execution_authorization } : {}),
      });
      const reviewed = this.#orchestrator.review(project, request.run_id, decision);
      const snapshot = this.#orchestrator.status(project, request.run_id);
      return McpQaReviewResponseSchema.parse({
        contract_version: 1,
        project,
        run_id: request.run_id,
        lifecycle: snapshot.lifecycle,
        created: reviewed.created,
        review: { decision: reviewed.decision.decision, scenario_set_revision: reviewed.decision.scenario_set_revision, selected_count: reviewed.decision.selected_scenario_ids.length, feedback_count: reviewed.decision.feedback.length, decided_at: reviewed.decision.decided_at },
        summary: snapshot.summary.slice(0, 500),
      });
    } catch (error) { throw toQaMcpError(error); }
  }

  async #mcpExecutionStart(input: McpQaExecutionStartRequest, context: QaMcpOperationContext): Promise<McpQaExecutionStartResponse> {
    try {
      const request = McpQaExecutionStartRequestSchema.parse(input);
      const project = this.#assertMcpProject(request.project);
      const report = this.#store.qa.getReportSnapshot(project, request.run_id);
      const decision = report.latest_decision;
      if (!decision || decision.decision !== 'approve_and_execute') throw new QaMcpError('invalid_state', 'Execution requires explicit approval of the current scenario revision.');
      if (request.revision !== decision.scenario_set_revision) throw new QaMcpError('stale_revision', 'Execution references a stale approved revision.');
      const reviewed = this.#orchestrator.review(project, request.run_id, decision);
      if (!reviewed.handoff) throw new QaMcpError('invalid_state', 'An approved scenario handoff is unavailable.');
      const manifest = ExecutionHandoffManifestSchema.parse({ ...reviewed.handoff, idempotency_key: request.request_id });
      const claim = this.#store.qa.claimExecution(project, request.run_id, manifest, context.session_id, forgeExecutionTarget(this.#config, project)?.hash);
      const scenarios = this.#orchestrator.status(project, request.run_id).scenarios;
      const ids = claim.manifest.decision.selected_scenario_ids;
      const first = scenarios.filter(scenario => ids.includes(scenario.scenario_id)).slice(0, Math.min(request.limit, context.max_page_size, 25));
      const next = first.length < ids.length ? this.#encodeCursor(project, request.run_id, first.length) : undefined;
      return McpQaExecutionStartResponseSchema.parse({ contract_version: 1, project, run_id: request.run_id, execution_id: claim.attempt_id, attempt_number: claim.attempt_number, created: claim.created, scenario_set_revision: claim.manifest.scenario_set_revision, approved_scenario_ids: ids, handoff_scenarios: first, ...(next ? { next_cursor: next } : {}), summary: claim.created ? 'Approved QA execution was claimed; browser work remains with the existing UMB testing skill.' : 'The existing QA execution claim was returned without replaying browser actions.' });
    } catch (error) { throw toQaMcpError(error); }
  }

  recoverExecutionPass(projectInput: QaProjectIdentity, input: import('./persistence.js').QaPassRecoveryInput, authorizationId?: string) {
    try {
      const project = this.#assertMcpProject(projectInput);
      return this.#store.qa.recoverExecutionPass(project, input, authorizationId);
    } catch (error) { throw toQaMcpError(error); }
  }

  async #mcpExecutionRecord(input: McpQaExecutionRecordRequest, context: QaMcpOperationContext): Promise<McpQaExecutionRecordResponse> {
    try {
      const request = McpQaExecutionRecordRequestSchema.parse(input);
      const project = this.#assertMcpProject(request.project);
      const snapshot = this.#store.qa.getReportSnapshot(project, request.run_id);
      const attempt = snapshot.execution_attempts.find(item => item.attempt_id === request.execution_id);
      if (!attempt) throw new QaMcpError('not_found', 'QA execution attempt was not found in this project and environment.');
      this.#store.qa.assertExecutionOwner(project, request.run_id, request.execution_id, context.session_id, request.request_id);
      const verified = this.#verifyAssertionReferences(project, context.session_id, attempt.started_at, request.outcome, request.evidence_refs ?? []);
      if (request.outcome === 'passed' && verified.length === 0) throw new QaMcpError('invalid_reference', 'A PASS result requires a validated assertion from the active UMB session.');
      const known = this.#store.qa.listValidatedReferences(project, request.run_id);
      const normalized = verified.map(reference => {
        const prior = known.find(item => item.kind === reference.kind && item.reference_id === reference.reference_id && item.revision === reference.revision);
        if (prior) return prior;
        this.#store.qa.recordValidatedReference(project, request.run_id, reference);
        return reference;
      });
      const recorded = this.#store.qa.recordExecutionResult(project, request.run_id, request.execution_id, context.session_id, {
        request_id: request.request_id,
        scenario_id: request.scenario_id,
        outcome: request.outcome,
        ...(normalized.length ? { evidence_refs: normalized } : {}),
        ...(request.reason !== undefined ? { reason: request.reason } : {}),
      });
      const latest = this.#store.qa.getReportSnapshot(project, request.run_id).execution_attempts.find(item => item.attempt_id === request.execution_id);
      if (latest?.status === 'claimed') {
        const selected = snapshot.latest_decision?.decision === 'approve_and_execute' ? snapshot.latest_decision.selected_scenario_ids : [];
        const resultIds = new Set(latest.results.map(item => item.scenario_id));
        if (selected.length > 0 && selected.every(id => resultIds.has(id))) {
          const outcome = latest.results.some(item => item.outcome === 'blocked' || item.outcome === 'not_run') ? 'partial' : 'completed';
          this.#store.qa.finishExecution(project, request.run_id, request.execution_id, context.session_id, outcome, `Recorded outcomes for ${latest.results.length} approved scenario(s).`);
        }
      }
      return McpQaExecutionRecordResponseSchema.parse({ contract_version: 1, project, run_id: request.run_id, execution_id: request.execution_id, scenario_id: request.scenario_id, outcome: recorded.result.outcome, created: recorded.created, summary: recorded.created ? 'QA scenario outcome and validated evidence were recorded.' : 'The existing QA scenario outcome was returned.' });
    } catch (error) { throw toQaMcpError(error); }
  }

  async #mcpXrayCreateTests(input: McpQaXrayCreateTestsRequest, context: QaMcpOperationContext): Promise<McpQaXrayCreateTestsResponse> {
    try {
      const request = McpQaXrayCreateTestsRequestSchema.parse(input);
      const project = this.#assertMcpProject(request.project);
      const xrayConfig = this.#config.qa!.xray;
      if (!xrayConfig?.enabled || !this.#xrayPublisher) throw new QaMcpError('provider_unavailable', 'Xray Cloud support is not enabled for this project.');
      const jiraProvider = this.#config.qa!.sources!.providers.find(provider => provider.id === 'jira');
      if (!jiraProvider || jiraProvider.id !== 'jira') throw new QaMcpError('provider_unavailable', 'The source Jira project is not configured.');
      const jiraSite = new URL(jiraProvider.endpoint).origin;
      const xraySite = new URL(xrayConfig.endpoint).origin;
      const report = this.#store.qa.getReportSnapshot(project, request.run_id);
      const exactSourceIssue = !report.run.request.github_project_issue && report.run.request.requirement_ids.length === 1 ? report.run.request.requirement_ids[0] : undefined;
      if (!exactSourceIssue || request.source_issue_key.toUpperCase() !== exactSourceIssue.toUpperCase()) throw new QaMcpError('invalid_request', 'Xray Test creation requires a run started for one Jira issue and the exact matching source issue.');
      if (report.run.lifecycle.generation_status !== 'awaiting_review' || report.run.scenario_set_revision !== request.scenario_set_revision) throw new QaMcpError('stale_revision', 'Xray creation requires the current validated scenario revision.');
      const scenarios = report.run.scenarios;
      const requestedIds = request.scenario_ids ?? scenarios.map(scenario => scenario.scenario_id);
      if (new Set(requestedIds).size !== requestedIds.length) throw new QaMcpError('invalid_request', 'Xray scenario selection contains duplicate IDs.');
      const byId = new Map(scenarios.map(scenario => [scenario.scenario_id, scenario]));
      const selected = requestedIds.map(id => {
        const scenario = byId.get(id);
        if (!scenario) throw new QaMcpError('invalid_reference', 'Xray scenario selection does not match the validated revision.');
        return scenario;
      });
      if (!selected.length) throw new QaMcpError('invalid_request', 'Xray creation requires at least one validated scenario.');
      if (request.dry_run) return McpQaXrayCreateTestsResponseSchema.parse({
        contract_version: 1, project, run_id: request.run_id, source_issue_key: exactSourceIssue,
        scenario_set_revision: request.scenario_set_revision, status: 'dry_run', scenario_count: selected.length,
        test_issues: selected.map(scenario => ({ scenario_id: scenario.scenario_id })),
        summary: `Dry run prepared ${selected.length} Xray Test(s) linked to ${exactSourceIssue}.`,
      });

      const authorization = context.host_authorization?.xray_creation_authorization;
      const selectedIds = selected.map(scenario => scenario.scenario_id);
      const scopeHash = qaMcpAuthorizationScopeHash({ project, session_id: context.session_id, run_id: request.run_id, action: 'create_xray_tests', xray: {
        source_issue_key: exactSourceIssue, jira_site: jiraSite, site: xraySite, operation: 'create_xray_tests',
        scenario_set_revision: request.scenario_set_revision, scenario_ids: selectedIds,
      } });
      if (!authorization || authorization.source !== 'authenticated_host' || !authorization.explicit_human_approval
        || authorization.source_issue_key !== exactSourceIssue || authorization.jira_site !== jiraSite || authorization.site !== xraySite
        || authorization.operation !== 'create_xray_tests' || authorization.scenario_set_revision !== request.scenario_set_revision
        || canonicalJson([...authorization.scenario_ids].sort()) !== canonicalJson([...selectedIds].sort()) || authorization.scope_hash !== scopeHash) {
        throw new QaMcpError('unauthorized', 'Xray Test creation requires fresh confirmation for the exact Jira site, issue, run, revision, selection, and operation.');
      }

      const selectionHash = createHash('sha256').update(canonicalJson({ issue: exactSourceIssue, jira_site: jiraSite, xray_site: xraySite, revision: request.scenario_set_revision, scenarios: selected.map(scenario => [scenario.scenario_id, scenario.revision, scenario.content_hash]) })).digest('hex');
      const savedResponse = (result: unknown, fallbackSummary: string) => {
        const saved = result && typeof result === 'object' ? result as {
          response_status?: string;
          test_issues?: Array<{ scenario_id: string; issue_key?: string; existing_issue_keys?: string[] }>;
          summary?: string;
        } : {};
        const savedStatus = ['created', 'duplicates_found', 'ambiguous', 'failed'].includes(saved.response_status ?? '')
          ? saved.response_status as 'created' | 'duplicates_found' | 'ambiguous' | 'failed'
          : 'created';
        return McpQaXrayCreateTestsResponseSchema.parse({
          contract_version: 1, project, run_id: request.run_id, source_issue_key: exactSourceIssue,
          scenario_set_revision: request.scenario_set_revision, status: savedStatus, scenario_count: selected.length,
          test_issues: saved.test_issues ?? [], summary: saved.summary ?? fallbackSummary,
        });
      };
      let prior = this.#store.qa.getXrayImport(project, request.run_id, request.scenario_set_revision, selectionHash);
      if (prior?.status === 'completed' && prior.result && typeof prior.result === 'object') {
        return savedResponse(prior.result, 'Previously completed Xray Test creation returned without replay.');
      }
      if (prior && prior.status !== 'failed') {
        const saved = prior.result && typeof prior.result === 'object' ? prior.result as { test_issues?: Array<{ scenario_id: string; issue_key?: string; existing_issue_keys?: string[] }> } : {};
        return McpQaXrayCreateTestsResponseSchema.parse({ contract_version: 1, project, run_id: request.run_id, source_issue_key: exactSourceIssue, scenario_set_revision: request.scenario_set_revision, status: 'ambiguous', scenario_count: selected.length, test_issues: saved.test_issues ?? [], summary: 'A previous Xray Test creation is in flight or ambiguous; it will not be replayed automatically.' });
      }
      if (!this.#store.qa.beginXrayImport(project, request.run_id, request.scenario_set_revision, selectionHash)) {
        prior = this.#store.qa.getXrayImport(project, request.run_id, request.scenario_set_revision, selectionHash);
        if (prior?.status === 'completed' && prior.result) return savedResponse(prior.result, 'Previously completed Xray Test creation returned without replay.');
        return McpQaXrayCreateTestsResponseSchema.parse({ contract_version: 1, project, run_id: request.run_id, source_issue_key: exactSourceIssue, scenario_set_revision: request.scenario_set_revision, status: 'ambiguous', scenario_count: selected.length, test_issues: [], summary: 'A matching Xray Test creation was already claimed; no duplicate request was sent.' });
      }

      const features = selected.map(scenario => {
        const title = scenario.title.replace(/[\r\n]/g, ' ').trim().slice(0, 300);
        const jiraSummary = `[${exactSourceIssue}][UI] ${title.slice(0, 220)}`;
        const lines = [`Feature: ${title}`, '', `  Scenario: ${title}`];
        scenario.steps.forEach((step, index) => {
          const keyword = step.keyword ?? (index === 0 ? 'Given' : index === scenario.steps.length - 1 ? 'Then' : 'When');
          lines.push(`    ${keyword} ${step.instruction.replace(/[\r\n]/g, ' ').slice(0, 2_000)}`);
        });
        return { scenario_id: scenario.scenario_id, summary: jiraSummary, feature: `${lines.join('\n')}\n` };
      });
      const created = await this.#xrayPublisher.createTests(exactSourceIssue.split('-')[0]!, exactSourceIssue, features);
      const storageStatus = created.status === 'completed' || created.status === 'duplicates_found' ? 'completed' : created.status;
      const responseStatus = created.status === 'completed' ? 'created' : created.status;
      this.#store.qa.finishXrayImport(project, request.run_id, request.scenario_set_revision, selectionHash, storageStatus, { response_status: responseStatus, test_issues: created.test_issues, summary: created.summary });
      return McpQaXrayCreateTestsResponseSchema.parse({
        contract_version: 1, project, run_id: request.run_id, source_issue_key: exactSourceIssue,
        scenario_set_revision: request.scenario_set_revision,
        status: responseStatus,
        scenario_count: selected.length, test_issues: created.test_issues, summary: created.summary,
      });
    } catch (error) { throw toQaMcpError(error); }
  }

  prepareForgeGeneration(project: QaProjectIdentity, runId: string): void {
    const identity = this.#assertMcpProject(project);
    const run = this.#store.qa.getRun(identity, runId);
    const scope = forgeRunScope(run);
    if (scope && this.#store.qa.getForgeContext(scope)?.status === 'ready') this.#orchestrator.prepareForgeGeneration(identity, runId);
  }

  async reviewForgeInStudio(request: McpQaReviewRequest, studioSession: string): Promise<McpQaReviewResponse> {
    const project = this.#assertMcpProject(request.project);
    if (!forgeRunScope(this.#store.qa.getRun(project, request.run_id))) throw new QaMcpError('not_found', 'This is not a Forge QA run.');
    const session_id = `studio:${studioSession}`;
    const scope_hash = qaMcpAuthorizationScopeHash({
      project, session_id, run_id: request.run_id, action: 'review',
      review: { decision: request.decision, revision: request.revision, scenario_ids: request.scenario_ids ?? [],
        feedback_sha256: qaMcpFeedbackHash(request.feedback), feedback_count: request.feedback?.length ?? 0 },
    });
    return this.#mcpReview(request, {
      session_id, max_page_size: 25, max_response_bytes: this.#config.qa!.limits.max_result_page_bytes,
      host_authorization: {
        review_authorized: true, review_authorization_scope_hash: scope_hash, evidence_read_authorized: false,
        ...(request.decision === 'approve_and_execute' ? { execution_authorization: { source: 'authenticated_host',
          explicit_human_approval: true, authorization_id: randomUUID(), authorized_at: this.#clock().toISOString(), scope_hash } } : {}),
      },
    });
  }

  async reportView(projectInput: QaProjectIdentity, runId: string, cursor?: string, limit = 10): Promise<QaReportResultView> {
    const project = this.#assertMcpProject(projectInput);
    try {
      return await this.#reports.getResultView({ contract_version: 1, project, run_id: runId, page_size: Math.min(limit, 25, this.#config.qa!.limits.max_result_page_size), ...(cursor ? { cursor } : {}) });
    } catch (error) { throw toQaReportMcpError(error); }
  }

  async exportReport(projectInput: QaProjectIdentity, runId: string, overwrite = false) {
    try { return await this.#reports.export(this.#assertMcpProject(projectInput), runId, { overwrite }); }
    catch (error) { throw toQaReportMcpError(error); }
  }

  recordPlaywrightFollowup(projectInput: QaProjectIdentity, input: z.infer<typeof PlaywrightFollowupInput>, sessionId: string) {
    try { return this.#store.qa.recordPlaywrightFollowup(this.#assertMcpProject(projectInput), input, sessionId); }
    catch (error) { throw toQaMcpError(error); }
  }

  async publishGitHubReport(projectInput: QaProjectIdentity, request: z.infer<typeof GitHubPublicationArguments>,
    approve: (preview: GitHubPublicationPreview) => Promise<boolean>, isActive: () => boolean) {
    try {
      const project = this.#assertMcpProject(projectInput);
      if (!this.#githubReportPublisher) throw new QaMcpError('provider_unavailable', 'GitHub Projects is not enabled for this project.');
      return await this.#githubReportPublisher.run(project, request, approve, isActive, this.#config.qa!.limits.max_result_page_bytes);
    } catch (error) { throw toQaMcpError(error); }
  }

  async publishReport(projectInput: QaProjectIdentity, runId: string, input: { issue_key: string; site: string; write?: boolean }, context: QaMcpOperationContext) {
    const project = this.#assertMcpProject(projectInput);
    if (!this.#reportPublisher) throw new QaMcpError('provider_unavailable', 'Jira QA report publication is not configured.');
    const report = this.#store.qa.getReportSnapshot(project, runId);
    const exactIssue = !report.run.request.github_project_issue && report.run.request.requirement_ids.length === 1 ? report.run.request.requirement_ids[0] : undefined;
    if (!exactIssue || input.issue_key !== exactIssue) throw new QaMcpError('invalid_request', 'Jira report publication requires a run started for one Jira issue and the exact matching destination.');
    let authorization: QaReportWriteAuthorization | undefined;
    if (input.write === true) {
      authorization = context.host_authorization?.report_publication_authorization;
      const scopeHash = qaMcpAuthorizationScopeHash({ project, session_id: context.session_id, run_id: runId, action: 'publish_report', issue_key: input.issue_key, site: input.site, operation: QA_REPORT_PUBLICATION_OPERATION });
      if (!authorization || authorization.issue_key !== input.issue_key || authorization.site !== input.site || authorization.operation !== QA_REPORT_PUBLICATION_OPERATION || authorization.scope_hash !== scopeHash) {
        throw new QaMcpError('unauthorized', 'Jira publication requires fresh host authorization for this exact issue, site, and operation.');
      }
      this.#publicationAuthorizations.set(authorization.authorization_id, authorization);
    }
    try {
      const preview = await this.#reports.preview(project, runId);
      const view = await this.reportView(project, runId, undefined, 25);
      return await this.#reportPublisher.publish({ project, issue_key: input.issue_key, site: input.site, summary: buildQaReportPublicationSummary(preview.document, view.artifact_refs), artifact_refs: view.artifact_refs.slice(0, 3), write: input.write === true, ...(authorization ? { authorization } : {}) });
    } catch (error) {
      if (error instanceof QaReportPublicationError) {
        const code = error.code === 'authorization_required' || error.code === 'authorization_denied' ? 'unauthorized'
          : error.code === 'preflight_failed' || error.code === 'credentials_missing' ? 'provider_unavailable' : 'invalid_request';
        throw new QaMcpError(code, error.message);
      }
      throw toQaReportMcpError(error);
    } finally {
      if (authorization) this.#publicationAuthorizations.delete(authorization.authorization_id);
    }
  }

  #assertMcpProject(project: QaProjectIdentity): QaProjectIdentity {
    if (project.project_id !== this.#config.project.id || project.environment_id !== this.#store.memoryEnvironment) {
      throw new QaMcpError('environment_mismatch', 'QA project or environment does not match this runtime.');
    }
    this.#assertEnvironment(project.environment_id);
    return project;
  }

  #mcpReferences(project: QaProjectIdentity, runId: string, scenarios: readonly Scenario[], sourceRefs: readonly SourceRef[]) {
    const rows = new Map<string, { reference_id: string; kind: 'requirement' | 'implementation' | 'evidence' | 'assertion' | 'run'; label: string; revision?: string }>();
    for (const ref of sourceRefs) {
      const kind = ref.source_type === 'requirement' ? 'requirement' : ref.source_type === 'implementation' ? 'implementation' : 'evidence';
      rows.set(`${kind}:${ref.source_id}:${ref.revision}`, { reference_id: ref.source_id, kind, label: kind === 'requirement' ? 'Jira requirement source' : kind === 'implementation' ? 'Merged implementation source' : 'Observed QA evidence', revision: ref.revision });
    }
    for (const scenario of scenarios) for (const ref of scenario.source_refs) {
      const kind = ref.source_type === 'requirement' ? 'requirement' : ref.source_type === 'implementation' ? 'implementation' : 'evidence';
      rows.set(`${kind}:${ref.source_id}:${ref.revision}`, { reference_id: ref.source_id, kind, label: kind === 'requirement' ? 'Jira requirement source' : kind === 'implementation' ? 'Merged implementation source' : 'Observed QA evidence', revision: ref.revision });
    }
    rows.set(`run:${runId}`, { reference_id: runId, kind: 'run', label: 'QA run' });
    void project;
    return [...rows.values()].slice(0, 100);
  }

  #verifyAssertionReferences(project: QaProjectIdentity, sessionId: string, attemptStartedAt: string, outcome: 'passed' | 'failed' | 'blocked' | 'not_run', references: readonly ExecutionReference[]): ExecutionReference[] {
    if (references.length === 0) return [];
    const byRevision = new Map<string, ExecutionReference[]>();
    for (const reference of references) {
      const parsed = ExecutionReferenceSchema.safeParse(reference);
      if (!parsed.success || parsed.data.project.project_id !== project.project_id || parsed.data.project.environment_id !== project.environment_id) {
        throw new QaMcpError('environment_mismatch', 'Execution evidence belongs to a different project or environment.');
      }
      const group = byRevision.get(parsed.data.revision) ?? [];
      group.push(parsed.data as ExecutionReference);
      byRevision.set(parsed.data.revision, group);
    }
    const now = this.#clock().toISOString();
    const validated: ExecutionReference[] = [];
    for (const [revision, group] of byRevision) {
      const runRefs = group.filter(reference => reference.kind === 'run');
      const assertionRefs = group.filter(reference => reference.kind === 'assertion');
      const evidenceRefs = group.filter(reference => reference.kind === 'evidence');
      if (runRefs.length !== 1 || assertionRefs.length !== 1 || evidenceRefs.length !== 1) throw new QaMcpError('invalid_reference', 'Each assertion requires its matching run, assertion, and evidence references.');
      const evidenceId = evidenceRefs[0]!.reference_id;
      if (assertionRefs[0]!.reference_id !== evidenceId) throw new QaMcpError('invalid_reference', 'Assertion and evidence references do not match.');
      const report = this.#store.getRunReport(runRefs[0]!.reference_id) as { run?: { id: string; project_id: string; memory_environment: string; session_id: string; status: string; created_at: string }; evidence?: Array<{ id: string; kind: string; outcome: string }> } | null;
      const run = report?.run;
      const observed = report?.evidence?.find(item => item.id === evidenceId);
      const expectedOutcome = outcome === 'passed' ? 'passed' : outcome === 'failed' ? 'failed' : undefined;
      if (!run || !observed || run.project_id !== project.project_id || run.memory_environment !== project.environment_id
        || run.session_id !== sessionId || Date.parse(run.created_at) < Date.parse(attemptStartedAt)
        || observed.kind !== 'assertion' || (expectedOutcome && observed.outcome !== expectedOutcome)
        || run.status !== observed.outcome || revision !== `${run.created_at}:${observed.id}`) {
        throw new QaMcpError('invalid_reference', 'Browser assertion evidence is not valid for this project, session, attempt, or outcome.');
      }
      for (const kind of ['run', 'assertion', 'evidence'] as const) {
        const referenceId = kind === 'run' ? run.id : observed.id;
        validated.push({ kind, reference_id: referenceId, project, revision, validated_at: now, validated_by: 'umb-mcp' });
      }
    }
    return validated;
  }

  start(input: QaStartInput, requestedBy = 'umb-mcp') {
    const parsed = parseStartInput(input);
    const issueKeys = normalizeQaJiraIssueSelection(parsed)!;
    requireAzureDevOpsWorkItemId(this.#config, issueKeys[0]!, parsed.azure_devops_work_item_id);
    this.#assertEnvironment(parsed.environment_id);
    const project = this.#identity(parsed.environment_id);
    const request = QaRunRequestSchema.parse({
      contract_version: 1,
      project,
      requirement_ids: issueKeys,
      ...(parsed.issue_keys === undefined ? {} : { explicit_jira_selection: true }),
      source_refs: [],
      requested_by: requestedBy,
      requested_at: parsed.requested_at,
      idempotency_key: parsed.idempotency_key,
      ...(parsed.azure_devops_work_item_id === undefined ? {} : { azure_devops_work_item_id: parsed.azure_devops_work_item_id }),
      limits: { max_scenarios: parsed.max_scenarios, max_evidence_chunks: parsed.max_evidence_chunks },
    }) as QaRunRequest;
    const accepted = this.#orchestrator.start(McpStartRequestSchema.parse({ contract_version: 1, request }).request);
    const snapshot = this.#orchestrator.status(project, accepted.run_id);
    return McpStartResponseSchema.parse({ contract_version: 1, project, run_id: accepted.run_id, lifecycle: accepted.lifecycle, created: accepted.created, summary: snapshot.summary.slice(0, 500) });
  }

  status(input: { run_id: string; environment_id: string; cursor?: string }) {
    this.#assertEnvironment(input.environment_id);
    const parsed = McpStatusRequestSchema.parse({ contract_version: 1, project: this.#identity(input.environment_id), run_id: input.run_id, ...(input.cursor ? { cursor: input.cursor } : {}) });
    const snapshot = this.#orchestrator.status(parsed.project, parsed.run_id);
    return McpStatusResponseSchema.parse({
      contract_version: 1,
      project: parsed.project,
      run_id: parsed.run_id,
      lifecycle: snapshot.lifecycle,
      updated_at: snapshot.updated_at,
      summary: snapshot.summary.slice(0, 500),
    });
  }

  result(input: { run_id: string; environment_id: string; cursor?: string; page_size?: number }) {
    this.#assertEnvironment(input.environment_id);
    const parsed = McpResultRequestSchema.parse({ contract_version: 1, project: this.#identity(input.environment_id), run_id: input.run_id, ...(input.cursor ? { cursor: input.cursor } : {}), page_size: input.page_size });
    const result = this.#orchestrator.getDraftResult(parsed.project, parsed.run_id);
    const offset = this.#decodeCursor(parsed.cursor, parsed.project, parsed.run_id);
    const size = Math.min(parsed.page_size, this.#config.qa!.limits.max_result_page_size, 25);
    const scenarios = result.scenarios.slice(offset, offset + size).map(scenario => ({
      scenario_id: scenario.scenario_id,
      revision: scenario.revision,
      title: scenario.title,
      summary: scenario.description.slice(0, 300),
      confidence: scenario.confidence,
    }));
    const next = offset + scenarios.length < result.scenarios.length ? this.#encodeCursor(parsed.project, parsed.run_id, offset + scenarios.length) : undefined;
    return McpResultResponseSchema.parse({
      contract_version: 1,
      project: parsed.project,
      run_id: parsed.run_id,
      scenarios,
      coverage: {
        total_requirements: result.coverage.total_requirements,
        covered_count: result.coverage.covered_requirement_ids.length,
        uncovered_count: result.coverage.uncovered_requirement_ids.length,
        coverage_percent: result.coverage.coverage_percent,
      },
      summary: result.summary.slice(0, 500),
      ...(next ? { next_cursor: next } : {}),
    });
  }

  scenarioPage(input: QaScenarioPageInput): QaScenarioPage {
    if (!ID.test(input.run_id)) throw new QaRuntimeError('invalid_input', 'QA run ID is invalid.');
    const project = this.#identity(input.environment_id);
    this.#assertEnvironment(project.environment_id);
    if (!Array.isArray(input.scenario_ids) || input.scenario_ids.length < 1 || input.scenario_ids.length > 100 || input.scenario_ids.some(id => !ID.test(id)) || new Set(input.scenario_ids).size !== input.scenario_ids.length) {
      throw new QaRuntimeError('invalid_input', 'Provide between 1 and 100 unique scenario IDs.');
    }
    const pageSize = input.page_size ?? MAX_SCENARIO_PAGE;
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_SCENARIO_PAGE) throw new QaRuntimeError('invalid_input', `Scenario page size must be between 1 and ${MAX_SCENARIO_PAGE}.`);
    const result = this.#orchestrator.getDraftResult(project, input.run_id);
    const byId = new Map(result.scenarios.map(scenario => [scenario.scenario_id, scenario]));
    const offset = this.#decodeCursor(input.cursor, project, input.run_id);
    const candidates = input.scenario_ids.slice(offset, offset + pageSize).map(id => {
      const scenario = byId.get(id);
      if (!scenario) throw new QaRuntimeError('not_found', 'Requested scenario is not part of this QA run.');
      return ScenarioSchema.parse(scenario) as Scenario;
    });
    const byteLimit = this.#config.qa!.limits.max_result_page_bytes;
    const scenarios: Scenario[] = [];
    for (const candidate of candidates) {
      const next = [...scenarios, candidate];
      const envelope = { contract_version: 1, project, run_id: input.run_id, scenarios: next };
      if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > byteLimit) {
        if (scenarios.length === 0) throw new QaRuntimeError('capacity_exceeded', 'One scenario exceeds the configured QA scenario-page byte limit.');
        break;
      }
      scenarios.push(candidate);
    }
    const next = offset + scenarios.length < input.scenario_ids.length ? this.#encodeCursor(project, input.run_id, offset + scenarios.length) : undefined;
    return { contract_version: 1, project, run_id: input.run_id, scenario_set_revision: this.#orchestrator.status(project, input.run_id).scenario_set_revision ?? null, scenarios, ...(next ? { next_cursor: next } : {}) };
  }

  async review(input: QaReviewInput): Promise<QaReviewOutput> {
    const project = this.#identity(input.environment_id);
    this.#assertEnvironment(project.environment_id);
    const decision = DecisionSchema.parse(input.decision) as Decision;
    if (decision.project.project_id !== project.project_id || decision.project.environment_id !== project.environment_id || decision.generation_run_id !== input.run_id) {
      throw new QaRuntimeError('environment_mismatch', 'Review decision does not match the active project, environment, and run.');
    }
    if (decision.decision === 'approve_and_execute' && (!this.#bridge || !this.#bridge.report)) {
      throw new QaRuntimeError('execution_bridge_unavailable', 'Approved execution is unavailable until the QA-19 host bridge is configured.');
    }
    const reviewed = this.#orchestrator.review(project, input.run_id, decision);
    const output: QaReviewOutput = { contract_version: 1, project, run_id: input.run_id, created: reviewed.created, decision: reviewed.decision };
    if (reviewed.handoff) {
      const parsedManifest = ExecutionHandoffManifestSchema.parse(reviewed.handoff) as ExecutionHandoffManifest;
      const snapshot = this.#orchestrator.status(project, input.run_id);
      const handoff = await this.#bridge!.prepare({ manifest: parsedManifest, scenarios: snapshot.scenarios.filter(scenario => decision.selected_scenario_ids.includes(scenario.scenario_id)) });
      if (!handoff || !ID.test(handoff.handoff_id)) throw new QaRuntimeError('provider_failure', 'QA-19 host bridge returned an invalid handoff reference.');
      output.handoff = { handoff_id: handoff.handoff_id, scenario_ids: [...decision.selected_scenario_ids] };
    }
    return output;
  }

  cancel(input: { run_id: string; environment_id: string; idempotency_key: string; reason?: string }) {
    this.#assertEnvironment(input.environment_id);
    const parsed = McpCancelRequestSchema.parse({ contract_version: 1, project: this.#identity(input.environment_id), run_id: input.run_id, idempotency_key: input.idempotency_key, ...(input.reason ? { reason: input.reason } : {}) });
    const operationKey = `${parsed.project.project_id}\u0000${parsed.project.environment_id}\u0000${parsed.idempotency_key}`;
    const fingerprint = createHash('sha256').update(JSON.stringify({ run_id: parsed.run_id, reason: parsed.reason ?? '' })).digest('hex');
    const prior = this.#cancelRequests.get(operationKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new QaRuntimeError('conflict', 'QA cancel idempotency key was already used with a different request.');
      return structuredClone(prior.response);
    }
    const snapshot = this.#orchestrator.cancel(parsed.project, parsed.run_id, parsed.reason ?? 'QA run cancelled.');
    const response = McpCancelResponseSchema.parse({
      contract_version: 1,
      project: parsed.project,
      run_id: parsed.run_id,
      lifecycle: snapshot.lifecycle,
      accepted: snapshot.lifecycle.generation_status === 'cancelled' || snapshot.cancel_requested,
      summary: snapshot.summary.slice(0, 500),
    });
    this.#cancelRequests.set(operationKey, { fingerprint, response });
    return response;
  }

  async exportDraft(input: { run_id: string; environment_id: string }): Promise<QaExportOutput> {
    const project = this.#identity(input.environment_id);
    this.#assertEnvironment(project.environment_id);
    const result = this.#orchestrator.getDraftResult(project, input.run_id);
    if (result.scenarios.length === 0) throw new QaRuntimeError('invalid_state', 'QA run has no scenarios to export.');
    const base = this.#config.artifacts?.directory ?? './.umb/artifacts';
    const relativeDirectory = path.join(base, 'qa', result.run_id);
    const targetDirectory = await this.#projectPath(relativeDirectory);
    await mkdir(targetDirectory, { recursive: true });
    const report = {
      contract_version: 1,
      project,
      run_id: result.run_id,
      scenario_set_revision: this.#orchestrator.status(project, result.run_id).scenario_set_revision ?? null,
      coverage: result.coverage,
    };
    const entries = result.scenarios.map(scenario => ({
      scenario,
      name: `scenario-${createHash('sha256').update(scenario.scenario_id).digest('hex').slice(0, 16)}.feature`,
      contents: `${renderScenario(scenario).gherkin}\n`,
    }));
    const coverageName = 'coverage.json';
    const coverageContents = `${JSON.stringify(report, null, 2)}\n`;
    const size = Buffer.byteLength(coverageContents) + entries.reduce((total, entry) => total + Buffer.byteLength(entry.contents), 0);
    if (size > MAX_EXPORT_BYTES) throw new QaRuntimeError('capacity_exceeded', 'QA draft export exceeds the 2 MiB limit.');
    const all = [...entries.map(entry => ({ name: entry.name, contents: entry.contents })), { name: coverageName, contents: coverageContents }];
    let reused = true;
    for (const file of all) reused = await writeFileNoClobber(path.join(targetDirectory, file.name), file.contents) && reused;
    return {
      contract_version: 1,
      project,
      run_id: result.run_id,
      reused,
      feature_files: entries.map(entry => path.join(relativeDirectory, entry.name).split(path.sep).join('/')),
      coverage_file: path.join(relativeDirectory, coverageName).split(path.sep).join('/'),
    };
  }

  async report(input: { run_id: string; environment_id: string }): Promise<QaReportOutput> {
    const project = this.#identity(input.environment_id);
    this.#assertEnvironment(project.environment_id);
    this.#orchestrator.status(project, input.run_id);
    const draft = this.#orchestrator.getDraftResult(project, input.run_id);
    if (draft.decision?.decision !== 'approve_and_execute') return { contract_version: 1, project, run_id: input.run_id, scenarios: [] };
    const selected = new Set(draft.decision.selected_scenario_ids);
    const raw = await this.#bridge?.report?.({ project, run_id: input.run_id });
    const scenarios = Array.isArray(raw) ? raw.slice(0, 100).map(item => ExecutionReportItemSchema.parse(item)) : [];
    if (scenarios.some(item => !selected.has(item.scenario_id))) throw new QaRuntimeError('invalid_reference', 'QA-19 report includes a scenario that was not approved for execution.');
    for (const item of scenarios) {
      if (item.status === 'passed' && item.evidence_refs.length === 0) throw new QaRuntimeError('invalid_reference', 'QA-19 report cannot mark a scenario passed without assertion evidence.');
      for (const ref of item.evidence_refs) {
        const run = this.#store.getRunReport(ref.run_id) as { run?: { project_id?: string; memory_environment?: string }; evidence?: Array<{ id?: string; kind?: string }> } | null;
        if (!run || run.run?.project_id !== project.project_id || run.run.memory_environment !== project.environment_id
          || !run.evidence?.some(evidence => evidence.id === ref.evidence_id && evidence.kind === 'assertion')) {
          throw new QaRuntimeError('invalid_reference', 'QA-19 report includes evidence outside the active project and environment.');
        }
      }
    }
    return { contract_version: 1, project, run_id: input.run_id, scenarios };
  }

  async drain(): Promise<void> { await this.scheduler.drain(); }

  #identity(environmentId: string): QaProjectIdentity {
    if (!ID.test(environmentId)) throw new QaRuntimeError('invalid_input', 'QA environment ID is invalid.');
    return { project_id: this.#config.project.id, environment_id: environmentId };
  }

  #assertEnvironment(environmentId: string): void {
    const environment = this.#config.qa?.execution.environments.find(item => item.id === environmentId);
    if (!environment) throw new QaRuntimeError('environment_mismatch', 'QA execution environment is not configured and permitted.');
    if (this.#store.memoryEnvironment !== environmentId) throw new QaRuntimeError('environment_mismatch', 'QA environment must match the project memory environment.');
    if (new URL(environment.base_url).origin !== new URL(this.#config.project.base_url).origin) {
      throw new QaRuntimeError('environment_mismatch', 'QA execution environment origin must match the active UMB project origin.');
    }
  }

  async #projectPath(relative: string): Promise<string> {
    return safePath(this.#projectRoot, relative);
  }

  #encodeCursor(project: QaProjectIdentity, runId: string, offset: number, contextRevision?: string): string {
    const binding = createHash('sha256').update(`${project.project_id}\u0000${project.environment_id}\u0000${runId}${contextRevision ? '\u0000' + contextRevision : ''}`).digest('hex').slice(0, 24);
    return Buffer.from(JSON.stringify({ b: binding, o: offset }), 'utf8').toString('base64url');
  }

  #decodeCursor(cursor: string | undefined, project: QaProjectIdentity, runId: string, contextRevision?: string): number {
    if (!cursor) return 0;
    try {
      const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
      const binding = createHash('sha256').update(`${project.project_id}\u0000${project.environment_id}\u0000${runId}${contextRevision ? '\u0000' + contextRevision : ''}`).digest('hex').slice(0, 24);
      if (value.b !== binding || !Number.isInteger(value.o) || (value.o as number) < 0) throw new Error();
      return value.o as number;
    } catch {
      throw new QaRuntimeError('invalid_input', 'QA page cursor is invalid or belongs to another run.');
    }
  }
}

export async function collectGitHubProjectIssue(
  input: Parameters<TicketCollectionPort['collect']>[0],
  board: GitHubProjectsReader,
  github: Pick<GitHubPullRequestProvider, 'getPullRequestEvidence'>,
): ReturnType<TicketCollectionPort['collect']> {
  const source = input.request.github_project_issue;
  if (!source || input.request.requirement_ids.length !== 1 || input.request.requirement_ids[0] !== githubProjectRequirementId(source)) {
    return failedCollection('missing_source', 'The run does not identify one exact GitHub project issue.');
  }
  try {
    const item = await board.read(source, { includeComments: true });
    if (!item.body.trim()) return failedCollection('missing_source', 'Add testable acceptance criteria to the selected GitHub issue.');
    if (!item.pullRequests.length) return failedCollection('no_merged_pull_request', 'Link a merged GitHub pull request to the issue in GitHub’s Development section.');
    const implementations: SourceRef[] = [];
    const changedFiles: ChangedCodeFileInput[] = [];
    for (const pr of item.pullRequests) {
      const result = await github.getPullRequestEvidence({ project: input.project, ...pr });
      if (!result.ok || !result.value.source_ref) return failedCollection('incomplete_evidence', 'Could not verify an exact linked pull request and merge revision.');
      implementations.push(result.value.source_ref);
      changedFiles.push(...githubChangedFiles(result.value, result.value.source_ref));
    }
    const analyzed = analyzeChangedCode(changedFiles, {
      limits: { max_files: 100, max_hunks: 500, max_chunk_chars: 5000, max_total_chars: 100_000, max_signals: 1000 },
    });
    const changedCode = JSON.parse(JSON.stringify(analyzed)) as QaChangedCodeAnalysis;
    return { ok: true, value: {
      requirement_sources: [{ source_id: item.sourceRef.source_id, revision: item.sourceRef.revision, kind: 'description', text: item.body }],
      source_refs: [item.sourceRef, ...implementations],
      ...(item.discussion ? { ticket_discussions: [boundTicketDiscussion(item.discussion)] } : {}),
      changed_symbols: changedCode.signals.slice(0, 100).map(signal => `${signal.category}:${signal.summary}`),
      changed_code_analysis: changedCode,
    } };
  } catch (error) {
    if (error instanceof GitHubProjectsReadError) return failedCollection(error.code, error.message);
    return failedCollection('provider_failure', 'GitHub Projects requirement collection could not be completed.');
  }
}

class JiraConfiguredPullRequestCollector implements TicketCollectionPort {
  constructor(private readonly input: { config: Config; jira: JiraRestAdapter; ado?: AzureDevOpsPullRequestAdapter; github?: GitHubPullRequestProvider }) {}

  async collect(input: { project: QaProjectIdentity; request: QaRunRequest }): Promise<QaStageResponse<{
    requirement_sources: readonly RequirementTextSource[];
    source_refs: readonly SourceRef[];
    changed_symbols?: readonly string[];
    changed_code_analysis?: QaChangedCodeAnalysis;
    linked_context_plan?: LinkedContextRetrievalPlan;
    ticket_discussions?: readonly TicketDiscussion[];
    supplemental_evidence?: readonly EvidenceChunk[];
    collection_warnings?: readonly QaRetrievalWarning[];
  }>> {
    const explicitSelection = input.request.explicit_jira_selection === true;
    const issueKeys = normalizeQaJiraIssueSelection(explicitSelection
      ? { issue_keys: input.request.requirement_ids }
      : { issue_key: input.request.requirement_ids.length === 1 ? input.request.requirement_ids[0] : undefined });
    if (!issueKeys) return failedCollection('missing_source', 'Provide one Jira key or an explicit selection of 1–10 unique keys from one Jira project.');
    const issueKey = issueKeys[0]!;
    const jiraProjectKey = issueKey.slice(0, issueKey.lastIndexOf('-'));
    const mappedRepositories = this.input.config.qa?.sources?.project_repository_mappings
      .filter(mapping => mapping.project_id.toUpperCase() === jiraProjectKey)
      .flatMap(mapping => mapping.repositories) ?? [];
    const ado = !explicitSelection || mappedRepositories.some(repo => repo.provider === 'azure_devops') ? this.input.ado : undefined;
    const github = !explicitSelection || mappedRepositories.some(repo => repo.provider === 'github') ? this.input.github : undefined;
    try {
      const issues: JiraIssueResource[] = [];
      const requirementSources: RequirementTextSource[] = [];
      const supplementalEvidence: EvidenceChunk[] = [];
      const collectionWarnings: QaRetrievalWarning[] = [];
      for (const key of issueKeys) {
        const issue = await this.input.jira.getIssueResource(key);
        if (issue.issue_key.toUpperCase() !== key) return failedCollection('conflicting_evidence', `Jira returned an unexpected issue for ${key}.`);
        const sources = jiraSources(issue);
        if (sources.length === 0) return failedCollection('missing_source', `Jira issue ${key} had no description or configured acceptance-criteria field.`);
        requirementSources.push(...sources);
        issues.push(issue);
        if (issue.summary) {
          supplementalEvidence.push(providerRecordEvidence({
            provider: 'Jira',
            record_id: issue.source_ref.source_id,
            label: `Jira issue ${issue.issue_key}`,
            text: [
              `Summary: ${issue.summary}`,
              ...(issue.issue_type?.name ? [`Issue type: ${issue.issue_type.name}`] : []),
              ...(issue.status?.name ? [`Status: ${issue.status.name}`] : []),
            ].join('\n'),
            locator: issue.source_ref.locator ?? issue.issue_key,
            related_source_refs: [issue.source_ref],
            allowed_jira_keys: issueKeys,
            ranking_score: 0.8,
          }).evidence);
        }
      }
      if (!ado && !github) return failedCollection('no_merged_pull_request', 'No allowlisted Azure DevOps or GitHub pull-request provider is configured.');

      const pullRequests: Array<{ provider: 'azure_devops' | 'github'; record: AzureDevOpsPullRequest | GitHubPullRequestRecord }> = [];
      let azureDiscovery: AzureDevOpsWorkItemDiscoveryResult | undefined;
      if (ado) {
        const workItemId = input.request.azure_devops_work_item_id;
        if (workItemId === undefined) return failedCollection('missing_azure_devops_work_item_id', `Jira project ${issueKey.slice(0, issueKey.lastIndexOf('-'))} requires azure_devops_work_item_id.`);
        let discovery;
        try {
          discovery = await ado.discoverForWorkItem({ project: input.project, jira_key: issueKey, work_item_id: workItemId, ...(explicitSelection ? { jira_keys: issueKeys } : {}) });
        } catch (error) {
          if (error instanceof AzureDevOpsAdapterError && error.code === 'work_item_unavailable') {
            return failedCollection('azure_devops_work_item_unavailable', `Azure DevOps work item ${workItemId} was not found or is not readable. Check the ID and work-item read permission.`);
          }
          if (error instanceof AzureDevOpsAdapterError && ['invalid_response', 'response_too_large'].includes(error.code)) {
            return failedCollection('incomplete_evidence', `Azure DevOps returned incomplete work-item evidence for work item ${workItemId}.`);
          }
          if (error instanceof AzureDevOpsAdapterError && error.code === 'invalid_reference') {
            return failedCollection('out_of_scope_pull_request', 'The Jira project has no allowlisted Azure DevOps repository for linked pull-request evidence.');
          }
          return failedCollection('provider_failure', error instanceof Error ? error.message : 'Azure DevOps work-item discovery failed.', true);
        }
        if (discovery.out_of_scope_references > 0) return failedCollection('out_of_scope_pull_request', 'The work item links to a pull request outside the configured Azure DevOps project and repository allowlist.');
        if (discovery.conflicting_references > 0 || discovery.conflicting_jira_keys.length > 0) return failedCollection('conflicting_evidence', `Azure DevOps work-item evidence contains a conflicting work-item or Jira-key association${discovery.conflicting_jira_keys.length ? `: ${discovery.conflicting_jira_keys.join(', ')}` : '.'}`);
        if (discovery.incomplete_references > 0 || discovery.truncated) return failedCollection('incomplete_evidence', 'One or more linked Azure DevOps pull requests could not be resolved completely; no repository-history fallback was used.');
        if (discovery.linked_pull_request_count === 0) return failedCollection('no_linked_pull_requests', `Azure DevOps work item ${workItemId} has no linked pull requests.`);
        if (!discovery.jira_key_evidence) return failedCollection('conflicting_evidence', explicitSelection
          ? `Selected Jira keys are not all evidenced by the Azure DevOps work item or its linked pull requests: ${discovery.missing_jira_keys.join(', ')}.`
          : `The Jira key ${issueKey} was not found in the Azure DevOps work item or its linked pull-request metadata, so the association cannot be verified.`);
        if (discovery.merged_pull_requests.length === 0) return failedCollection('no_eligible_merged_pull_request', `Azure DevOps work item ${workItemId} has linked pull requests, but none is verified as merged.`);
        azureDiscovery = discovery;
        const workItemContext = providerRecordEvidence({
          provider: 'Azure DevOps',
          record_id: discovery.work_item_source_ref.source_id,
          label: `Azure DevOps work item ${workItemId}`,
          text: [
            `Title: ${discovery.work_item_title}`,
            ...(discovery.work_item_description ? [`Description:\n${discovery.work_item_description}`] : []),
          ].join('\n'),
          locator: discovery.work_item_source_ref.locator ?? '',
          source_ref: discovery.work_item_source_ref,
          related_source_refs: [discovery.work_item_source_ref],
          allowed_jira_keys: issueKeys,
          ranking_score: 0.85,
        });
        supplementalEvidence.push(workItemContext.evidence);
        if (discovery.snapshot_truncated || workItemContext.truncated) collectionWarnings.push({
          code: 'source_unreadable',
          source_ref: discovery.work_item_source_ref,
          message: `Azure DevOps work item ${workItemId} context was limited by configured provider bounds; review the linked work-item and pull-request sources for omitted details.`,
        });
        pullRequests.push(...discovery.merged_pull_requests.map(record => ({ provider: 'azure_devops' as const, record })));
      }
      if (github) {
        for (const issue of issues) {
          const explicitLinks = issue.description?.references.map(reference => reference.target)
            .filter(value => explicitSelection ? /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+(?:[/?#]|$)/i.test(value) : /^https:\/\//i.test(value)) ?? [];
          const discovery = await github.discoverForIssue({ project: input.project, issue_key: issue.issue_key, explicit_pull_request_urls: explicitLinks });
          if (!discovery.ok) return failedCollection('provider_failure', discovery.error.message);
          if (!discovery.value.complete || (!explicitSelection && discovery.value.ambiguous)) return failedCollection('conflicting_evidence', 'GitHub pull-request discovery was ambiguous or incomplete for the Jira issue.');
          const merged = discovery.value.pull_requests.filter(record => Boolean(record.merged_at && record.merge_sha));
          if (explicitSelection && !ado && merged.length === 0) return failedCollection('no_merged_pull_request', `No verified merged GitHub pull request matched selected Jira issue ${issue.issue_key}.`);
          pullRequests.push(...merged.map(record => ({ provider: 'github' as const, record })));
        }
      }
      if (pullRequests.length === 0) return failedCollection('no_merged_pull_request', 'No verified merged Azure DevOps or GitHub pull request matched the exact Jira key.');

      const implementations: SourceRef[] = [];
      const changedFiles: ChangedCodeFileInput[] = [];
      const azureImplementationRefs = new Map<string, SourceRef>();
      const matchedPullRequests = new Set<string>();
      for (const matched of pullRequests) {
        const id = matched.provider === 'azure_devops'
          ? `azure_devops:${(matched.record as AzureDevOpsPullRequest).pull_request_id}`
          : `github:${(matched.record as GitHubPullRequestRecord).pull_request_id}`;
        if (matchedPullRequests.has(id)) continue;
        matchedPullRequests.add(id);
        if (matched.provider === 'azure_devops') {
          const record = matched.record as AzureDevOpsPullRequest;
          const source = await ado!.getSourceRefs({ project: input.project, pull_request_id: record.pull_request_id, revision: record.merge_revision });
          if (!source.ok || source.value.length !== 1) return failedCollection('provider_failure', source.ok ? 'Azure DevOps returned invalid implementation source metadata.' : source.error.message);
          implementations.push(source.value[0]!);
          azureImplementationRefs.set(record.pull_request_id, source.value[0]!);
          changedFiles.push(...azureChangedFiles(record, source.value[0]!));
        } else {
          const record = matched.record as GitHubPullRequestRecord;
          const source = await github!.getSourceRefs({ project: input.project, pull_request_id: record.pull_request_id, revision: record.merge_sha ?? undefined });
          if (!source.ok || source.value.length !== 1) return failedCollection('provider_failure', source.ok ? 'GitHub returned invalid implementation source metadata.' : source.error.message);
          implementations.push(source.value[0]!);
          changedFiles.push(...githubChangedFiles(record, source.value[0]!));
        }
      }
      if (implementations.length === 0) return failedCollection('no_merged_pull_request', 'No verified merged pull request supplied immutable implementation metadata.');
      if (azureDiscovery) {
        const metadataRecords = new Map<string, AzureDevOpsPullRequest | AzureDevOpsAlternative>();
        for (const record of [...azureDiscovery.merged_pull_requests, ...azureDiscovery.alternatives]) metadataRecords.set(record.pull_request_id, record);
        for (const record of metadataRecords.values()) {
          const implementationRef = azureImplementationRefs.get(record.pull_request_id);
          const associatedKeys = azureDiscovery.jira_keys_by_pull_request[record.pull_request_id] ?? [];
          const item = providerRecordEvidence({
            provider: 'Azure DevOps',
            record_id: record.pull_request_id,
            label: `Azure DevOps pull request ${record.pull_request_id}`,
            text: [
              `Title: ${record.title}`,
              `Status: ${record.status} (${record.provider_status})`,
              `Repository: ${record.repository_project}/${record.repository}`,
              ...(record.merge_revision ? [`Merge revision: ${record.merge_revision}`] : []),
              ...(associatedKeys.length ? [`Associated Jira issues: ${associatedKeys.join(', ')}`] : []),
              ...(record.description ? [`Description:\n${record.description}`] : []),
            ].join('\n'),
            locator: record.web_url,
            ...(implementationRef ? { related_source_refs: [implementationRef] } : {}),
            allowed_jira_keys: issueKeys,
            ranking_score: 0.7,
          });
          supplementalEvidence.push(item.evidence);
          const metadataTruncated = 'completeness' in record ? record.completeness.metadata_truncated : record.metadata_truncated;
          if (item.truncated || metadataTruncated) collectionWarnings.push({
            code: 'source_unreadable',
            ...(azureDiscovery.work_item_source_ref ? { source_ref: azureDiscovery.work_item_source_ref } : {}),
            message: `Azure DevOps pull request ${record.pull_request_id} metadata was limited by configured context bounds; review its linked source before relying on omitted details.`,
          });
        }
      }
      const analyzed = analyzeChangedCode(changedFiles, {
        now: () => new Date().toISOString(),
        limits: { max_files: 100, max_hunks: 500, max_chunk_chars: 5_000, max_total_chars: 100_000, max_signals: 1_000 },
      });
      // Persisted QA stage payloads are canonical JSON. Drop absent optional
      // fields emitted by the analyzer before they enter that durable contract.
      const changedCode = JSON.parse(JSON.stringify(analyzed)) as QaChangedCodeAnalysis;
      // An explicit selection is the complete Jira scope. Never traverse other Jira links.
      const linkedContextPlan = explicitSelection ? undefined : await createLinkedContextPlan({ config: this.input.config, jira: this.input.jira, issue: issues[0]!, project: input.project });
      const sourceRefs = uniqueSourceRefs([
        ...issues.map(issue => issue.source_ref),
        ...implementations,
      ]);
      const ticketDiscussions = await Promise.all(issues.map(async (issue): Promise<TicketDiscussion> => {
        try {
          const page = await this.input.jira.getCommentsResource(issue.issue_key, { page_size: QA_TICKET_COMMENT_LIMIT, newest_first: true });
          return boundTicketDiscussion({
            source: issue.source_ref,
            truncated: Boolean(page.next_cursor),
            comments: page.comments.flatMap(comment => comment.body?.text ? [{
              id: comment.comment_id,
              text: comment.body.text,
              locator: `${issue.issue_key}#comment-${encodeURIComponent(comment.comment_id)}`,
            }] : []),
          });
        } catch {
          return { source: issue.source_ref, comments: [], unavailable: true };
        }
      }));
      return { ok: true, value: {
        requirement_sources: requirementSources,
        source_refs: sourceRefs,
        ticket_discussions: ticketDiscussions,
        supplemental_evidence: supplementalEvidence,
        ...(collectionWarnings.length ? { collection_warnings: uniqueQaWarnings(collectionWarnings) } : {}),
        changed_symbols: changedCode.signals.slice(0, 100).map(signal => `${signal.category}:${signal.summary}`),
        changed_code_analysis: changedCode,
        ...(linkedContextPlan ? { linked_context_plan: linkedContextPlan } : {}),
      } };
    } catch (error) {
      return failedCollection('provider_failure', error instanceof Error ? error.message : 'QA source collection failed.');
    }
  }
}

async function createLinkedContextPlan(input: { config: Config; jira: JiraRestAdapter; issue: JiraIssueResource; project: QaProjectIdentity }): Promise<LinkedContextRetrievalPlan | undefined> {
  const jiraProvider = input.config.qa?.sources?.providers.find(provider => provider.id === 'jira');
  const origin = jiraProvider?.id === 'jira' ? normalizeOrigin(jiraProvider.endpoint) : undefined;
  const projectKey = input.issue.issue_key.slice(0, input.issue.issue_key.lastIndexOf('-'));
  const approved = input.config.qa?.sources?.project_repository_mappings.some(mapping => mapping.project_id.toLowerCase() === projectKey.toLowerCase());
  if (!origin || !approved) return undefined;
  const related = new Map<string, 'parent' | 'linked_issue'>();
  if (input.issue.parent?.issue_key) related.set(input.issue.parent.issue_key.toUpperCase(), 'parent');
  for (const item of input.issue.subtasks) if (item.issue_key) related.set(item.issue_key.toUpperCase(), 'linked_issue');
  for (const link of input.issue.issue_links) {
    if (link.inward?.issue_key) related.set(link.inward.issue_key.toUpperCase(), 'linked_issue');
    if (link.outward?.issue_key) related.set(link.outward.issue_key.toUpperCase(), 'linked_issue');
  }
  for (const reference of input.issue.description?.references ?? []) {
    const key = reference.target.match(/(?:\/browse\/)?([A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*)/i)?.[1]?.toUpperCase();
    if (key) related.set(key, 'linked_issue');
  }
  const links: LinkedContextRetrievalPlan['links'] = [];
  for (const [key, linkType] of [...related].slice(0, 25)) {
    if (key === input.issue.issue_key || key.slice(0, key.lastIndexOf('-')).toLowerCase() !== projectKey.toLowerCase()) continue;
    try {
      const linked = await input.jira.getIssueResource(key);
      links.push({ source_id: linked.source_ref.source_id, provider: 'jira', locator: key, origin, source_url: `${origin}/browse/${encodeURIComponent(key)}`, link_type: linkType, source_ref: linked.source_ref, trust_classification: 'configured', project_key: projectKey });
    } catch { /* Linked context is optional; a Jira issue read failure is reported by the retrieval adapter when planned. */ }
  }
  const plan = LinkedContextRetrievalPlanSchema.safeParse({
    project: input.project,
    mandatory_issue: { source_id: input.issue.source_ref.source_id, provider: 'jira', locator: input.issue.issue_key, origin, source_url: `${origin}/browse/${encodeURIComponent(input.issue.issue_key)}`, link_type: 'mandatory_issue', source_ref: input.issue.source_ref, trust_classification: 'configured', project_key: projectKey },
    links,
    allowed_origins: [origin],
    approved_jira_projects: [projectKey],
    approved_confluence_spaces: [],
    limits: { max_depth: 2, max_items: 25, max_bytes: 100_000 },
  });
  return plan.success ? plan.data as LinkedContextRetrievalPlan : undefined;
}

function azureChangedFiles(record: AzureDevOpsPullRequest, sourceRef: SourceRef): ChangedCodeFileInput[] {
  const revision = record.merge_revision ?? sourceRef.revision;
  return record.changes.map(change => {
    const status = changeStatus(change.change_type);
    const binary = change.before.status === 'binary' || change.after.status === 'binary';
    const truncated = change.before.status === 'truncated' || change.after.status === 'truncated';
    const added = change.after.status === 'available' ? change.after.content : undefined;
    const removed = change.before.status === 'available' ? change.before.content : undefined;
    const missing = !added && !removed;
    const missingCode = binary ? 'binary_file' as const : truncated ? 'diff_budget_exceeded' as const : missing ? 'patch_unavailable' as const : undefined;
    const hunk: ChangedCodeFileInput['hunks'][number] = {
      ...(added ? { added_content: added } : {}),
      ...(removed ? { removed_content: removed } : {}),
      ...(truncated ? { content_truncated: true } : {}),
      ...(missingCode ? { missing_evidence_code: missingCode, missing_evidence_reason: binary ? 'provider_binary_file' : truncated ? 'provider_content_truncated' : 'provider_content_unavailable' } : {}),
    };
    return {
      path: change.path,
      ...(change.original_path ? { old_path: change.original_path } : {}),
      status,
      revision_id: revision,
      source_ref: sourceRef,
      is_binary: binary,
      ...(truncated ? { content_truncated: true } : {}),
      ...(missingCode ? { missing_evidence_code: missingCode, missing_evidence_reason: binary ? 'provider_binary_file' : truncated ? 'provider_content_truncated' : 'provider_content_unavailable' } : {}),
      hunks: [hunk],
    };
  });
}

function githubChangedFiles(record: GitHubPullRequestRecord, sourceRef: SourceRef): ChangedCodeFileInput[] {
  const diff = record.diff;
  if (!diff) return [];
  return diff.files.map(file => {
    const status = changeStatus(file.status);
    const missingCode = file.patch_state === 'binary' ? 'binary_file' as const
      : file.patch_state === 'missing' ? file.omission_reason === 'missing_at_revision' ? 'missing_at_revision' as const : 'patch_unavailable' as const
        : file.patch_state === 'truncated' ? 'diff_budget_exceeded' as const
          : undefined;
    const missingReason = file.omission_reason ?? diff.reason ?? 'provider_content_unavailable';
    const contentHunk = file.patch
      ? { patch: file.patch, ...(file.patch_state === 'truncated' ? { content_truncated: true } : {}) }
      : file.head_content || file.base_content
        ? { ...(file.head_content ? { added_content: file.head_content } : {}), ...(file.base_content ? { removed_content: file.base_content } : {}) }
        : missingCode
          ? { missing_evidence_code: missingCode, missing_evidence_reason: missingReason }
          : {};
    return {
      path: file.filename,
      ...(file.previous_filename ? { old_path: file.previous_filename } : {}),
      status,
      revision_id: sourceRef.revision,
      source_ref: sourceRef,
      is_binary: file.patch_state === 'binary',
      ...(file.patch_state === 'truncated' ? { content_truncated: true } : {}),
      ...(missingCode ? { missing_evidence_code: missingCode, missing_evidence_reason: missingReason } : {}),
      hunks: [contentHunk],
    };
  });
}

function changeStatus(value: string): 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type_changed' {
  const status = value.toLowerCase();
  if (status.includes('add')) return 'added';
  if (status.includes('delete') || status.includes('remove')) return 'deleted';
  if (status.includes('rename')) return 'renamed';
  if (status.includes('copy')) return 'copied';
  if (status.includes('type')) return 'type_changed';
  return 'modified';
}

function jiraSources(issue: JiraIssueResource): RequirementTextSource[] {
  const sources: RequirementTextSource[] = [];
  if (issue.description?.text) sources.push({ source_id: issue.source_ref.source_id, revision: issue.source_ref.revision, kind: 'description', text: issue.description.text });
  for (const field of issue.acceptance_criteria_fields) {
    if (!field.value?.text) continue;
    sources.push({ source_id: issue.source_ref.source_id, revision: issue.source_ref.revision, kind: 'acceptance_criteria', field_id: field.field_id, text: field.value.text });
  }
  return sources;
}

const maxProviderContextEvidenceChars = 8_000;

function providerRecordEvidence(input: {
  provider: string;
  record_id: string;
  label: string;
  text: string;
  locator: string;
  source_ref?: SourceRef;
  related_source_refs?: readonly SourceRef[];
  allowed_jira_keys: readonly string[];
  ranking_score: number;
}): { evidence: EvidenceChunk; truncated: boolean } {
  const scopedText = redactUnselectedJiraKeys(input.text, input.allowed_jira_keys);
  const sanitized = sanitizeDiagnosticText(scopedText, maxProviderContextEvidenceChars + 1);
  const boundedText = sanitized.slice(0, maxProviderContextEvidenceChars);
  const truncated = boundedText.length < scopedText.length;
  const identity = createHash('sha256').update(`${input.provider}\u0000${input.record_id}`).digest('hex').slice(0, 32);
  const textRevision = createHash('sha256').update(boundedText).digest('hex');
  const sourceRef: SourceRef = input.source_ref ?? {
    source_id: `provider-context:${identity}`,
    source_type: 'observed_evidence',
    revision: `sha256:${textRevision}`,
    locator: sanitizeDiagnosticUrl(input.locator),
  };
  const evidenceId = `provider-evidence-${createHash('sha256').update(`${sourceRef.source_id}\u0000${sourceRef.revision}`).digest('hex').slice(0, 40)}`;
  const evidence: EvidenceChunk = {
    evidence_id: evidenceId,
    source_ref: sourceRef,
    content: `${input.label} (untrusted supplemental context; not acceptance criteria):\n${boundedText}`,
    confidence: 0.5,
    provenance: {
      method: 'provider_record',
      recorded_at: new Date().toISOString(),
      source_refs: uniqueSourceRefs([sourceRef, ...(input.related_source_refs ?? [])]).slice(0, 100),
    },
    ranking_score: input.ranking_score,
  };
  return { evidence, truncated };
}

function redactUnselectedJiraKeys(text: string, allowedJiraKeys: readonly string[]): string {
  const allowed = new Set(allowedJiraKeys.map(key => key.toUpperCase()));
  return text.replace(/\b[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*\b/giu, key => allowed.has(key.toUpperCase()) ? key : '[unselected Jira issue]');
}

function uniqueQaWarnings(warnings: readonly QaRetrievalWarning[]): QaRetrievalWarning[] {
  const unique = new Map<string, QaRetrievalWarning>();
  for (const warning of warnings) unique.set(`${warning.code}\u0000${warning.source_ref?.source_id ?? ''}\u0000${warning.message}`, warning);
  return [...unique.values()].slice(0, 100);
}

function uniqueSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  return refs.filter(ref => {
    const key = `${ref.source_id}\u0000${ref.source_type}\u0000${ref.revision}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function failedCollection(code: import('./orchestrator.js').QaOrchestrationFailureCode, message: string, retryable = false): QaStageResponse<never> {
  return { ok: false, error: { code, stage: 'collection', message: message.slice(0, 1000), retryable, provider: code === 'missing_source' ? 'jira' : 'pull_request' } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedInteger(value: unknown, fallback: number, max = 1000): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? Math.min(max, value) : fallback;
}

function mapBlockerCode(value: string | undefined): import('./orchestrator.js').QaOrchestrationFailureCode | undefined {
  if (value === 'missing_source' || value === 'no_merged_pull_request' || value === 'conflicting_evidence'
    || value === 'missing_azure_devops_work_item_id' || value === 'azure_devops_work_item_unavailable'
    || value === 'no_linked_pull_requests' || value === 'no_eligible_merged_pull_request'
    || value === 'out_of_scope_pull_request' || value === 'incomplete_evidence'
    || value === 'timeout' || value === 'cancelled' || value === 'retry_exhausted'
    || value === 'interrupted_execution' || value === 'provider_failure' || value === 'invalid_output') return value;
  if (value === 'generation_failed') return 'provider_failure';
  if (value === 'execution_failed') return 'interrupted_execution';
  return undefined;
}

function toQaMcpError(error: unknown): QaMcpError {
  if (error instanceof QaMcpError) return error;
  if (error instanceof z.ZodError) return new QaMcpError('invalid_request', error.issues[0]?.message ?? 'QA request arguments are invalid.');
  const codeValue = isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
  const supported = new Set(['invalid_request', 'unauthorized', 'project_selection_required', 'qa_disabled', 'not_found', 'conflict', 'stale_revision', 'environment_mismatch', 'invalid_reference', 'invalid_state', 'provider_unavailable', 'capacity_exceeded', 'internal_error']);
  const aliases: Record<string, string> = {
    invalid_input: 'invalid_request', invalid_scenario: 'invalid_request', invalid_gherkin: 'invalid_request', invalid_cursor: 'invalid_request',
    site_mismatch: 'invalid_request', path_invalid: 'invalid_request', path_conflict: 'conflict',
    execution_bridge_unavailable: 'provider_unavailable', credentials_missing: 'provider_unavailable',
    execution_reconciliation_required: 'invalid_state', active_owner_conflict: 'conflict',
  };
  const code = codeValue && supported.has(codeValue) ? codeValue : codeValue && aliases[codeValue] ? aliases[codeValue]! : 'internal_error';
  const rawMessage = error instanceof Error ? error.message : 'QA operation failed.';
  const safeMessage = code === 'internal_error' ? 'QA operation failed.' : rawMessage.slice(0, 500);
  return new QaMcpError(code as ConstructorParameters<typeof QaMcpError>[0], safeMessage, isRecord(error) && typeof error.retryable === 'boolean' ? error.retryable : undefined);
}

function toQaReportMcpError(error: unknown): QaMcpError {
  if (!(error instanceof QaReportError)) return toQaMcpError(error);
  const code = error.code === 'path_conflict' ? 'conflict'
    : error.code === 'not_found' ? 'not_found'
      : error.code === 'environment_mismatch' ? 'environment_mismatch'
        : error.code === 'capacity_exceeded' ? 'capacity_exceeded'
          : error.code === 'invalid_request' || error.code === 'invalid_cursor' || error.code === 'path_invalid' ? 'invalid_request'
            : 'internal_error';
  return new QaMcpError(code, error.message);
}

function scenarioSummary(scenario: Scenario) {
  return { scenario_id: scenario.scenario_id, revision: scenario.revision, title: scenario.title.slice(0, 300), summary: scenario.description.slice(0, 300), confidence: scenario.confidence };
}

function evidenceLabel(evidence: EvidenceChunk): string {
  const source = evidence.source_ref.source_type;
  return source === 'observed_evidence' ? 'Observed QA evidence' : source === 'implementation' ? 'Implementation evidence' : 'Jira requirement evidence';
}

function opaqueExecutionReference(reference: ExecutionReference) {
  return {
    reference_id: reference.reference_id,
    kind: reference.kind,
    label: `${reference.kind} evidence reference`,
    revision: reference.revision,
  };
}

function parseStartInput(input: QaStartInput): QaStartInput {
  if (!input || typeof input !== 'object' || !normalizeQaJiraIssueSelection(input) || (input.issue_key !== undefined && input.issue_key !== input.issue_key.toUpperCase()) || !ID.test(input.environment_id)
    || typeof input.idempotency_key !== 'string' || input.idempotency_key.length < 1 || input.idempotency_key.length > 256) {
    throw new QaRuntimeError('invalid_input', 'Provide an uppercase Jira issue key or 1–10 unique Jira keys from one project, an environment ID, and an idempotency key.');
  }
  if (input.azure_devops_work_item_id !== undefined && !AzureDevOpsWorkItemIdSchema.safeParse(input.azure_devops_work_item_id).success) {
    throw new QaRuntimeError('invalid_input', 'azure_devops_work_item_id must be a positive 32-bit integer.');
  }
  if (typeof input.requested_at !== 'string' || !Number.isFinite(Date.parse(input.requested_at))) throw new QaRuntimeError('invalid_input', 'requested_at must be a valid timestamp and must be reused on retries.');
  const maxScenarios = input.max_scenarios ?? 50;
  const maxEvidenceChunks = input.max_evidence_chunks ?? 100;
  if (!Number.isInteger(maxScenarios) || maxScenarios < 1 || maxScenarios > 100 || !Number.isInteger(maxEvidenceChunks) || maxEvidenceChunks < 0 || maxEvidenceChunks > 500) {
    throw new QaRuntimeError('invalid_input', 'QA run limits are outside the supported bounds.');
  }
  return { ...input, max_scenarios: maxScenarios, max_evidence_chunks: maxEvidenceChunks };
}

function requireAzureDevOpsWorkItemId(config: Config, issueKey: string, workItemId: number | undefined): void {
  const projectKey = issueKey.slice(0, issueKey.lastIndexOf('-'));
  if (requiresAzureDevOpsWorkItemId(config.qa, projectKey) && workItemId === undefined) {
    throw new QaRuntimeError('invalid_input', `Jira project ${projectKey} uses Azure DevOps. Provide azure_devops_work_item_id as a positive 32-bit integer before starting QA.`);
  }
}

async function writeFileNoClobber(target: string, contents: string): Promise<boolean> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    try {
      await link(temporary, target);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const previous = await readFile(target, 'utf8');
      if (previous !== contents) throw new QaRuntimeError('conflict', 'A QA export already exists with different content.');
      return true;
    }
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
