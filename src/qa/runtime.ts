import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, link, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { safePath, type Config } from '../config/config.js';
import type { Store } from '../memory/store.js';
import { z } from 'zod';
import { AzureDevOpsPullRequestAdapter } from './providers/azure-devops.js';
import { JiraRestAdapter, type JiraIssueResource } from './jira/rest.js';
import { LocalUmbKnowledgeRetrievalAdapter, type LocalUmbKnowledgeReader } from './retrieval.js';
import { createHttpGenerationPort } from './http-generation-adapter.js';
import { createScenarioGenerationService } from './scenario-generation.js';
import { QaOrchestrator, QaPersistenceRunStore, type GenerationCoordinatorPort, type QaScheduler, type QaStageResponse, type TicketCollectionPort } from './orchestrator.js';
import { renderScenario } from './validation.js';
import {
  DecisionSchema,
  ExecutionHandoffManifestSchema,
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
  type Decision,
  type ExecutionHandoffManifest,
  type QaProjectIdentity,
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
  clock?: () => Date;
};

export type QaStartInput = {
  issue_key: string;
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
  readonly #orchestrator: QaOrchestrator;
  readonly #config: Config;
  readonly #store: Store;
  readonly #projectRoot: string;
  readonly #bridge?: QaExecutionBridge;
  readonly #clock: () => Date;
  readonly #cancelRequests = new Map<string, { fingerprint: string; response: ReturnType<typeof McpCancelResponseSchema.parse> }>();

  constructor(input: { config: Config; store: Store; projectRoot: string }, overrides: QaRuntimeOverrides = {}) {
    if (!input.config.qa?.enabled) throw new Error('QA runtime can only be created for an enabled project.');
    this.#config = input.config;
    this.#store = input.store;
    this.#projectRoot = input.projectRoot;
    this.#bridge = overrides.executionBridge;
    this.#clock = overrides.clock ?? (() => new Date());
    this.scheduler = overrides.scheduler ?? new BackgroundQaScheduler(Math.min(input.config.qa.limits.max_active_runs, 8));
    const environment = overrides.environment ?? process.env;
    const jiraProvider = input.config.qa.sources?.providers.find(provider => provider.id === 'jira');
    if (!jiraProvider || jiraProvider.id !== 'jira') throw new QaRuntimeError('invalid_input', 'Enabled QA requires a configured Jira provider.');
    const jira = new JiraRestAdapter(jiraProvider, { fetcher: overrides.fetch, environment });
    const ado = input.config.qa.sources?.allowed_providers.includes('azure_devops')
      ? new AzureDevOpsPullRequestAdapter({ config: input.config, env: environment, fetch: overrides.fetch })
      : undefined;
    const collector = overrides.collector ?? new JiraAzureDevOpsCollector(jira, ado);
    const retrieval = overrides.retrieval ?? new LocalUmbKnowledgeRetrievalAdapter(input.store as unknown as LocalUmbKnowledgeReader, { include_unverified_yaml: true });
    const model = input.config.qa.model;
    const generationPort = model
      ? createHttpGenerationPort({
        endpoint: model.endpoint,
        ...(model.credential_env && environment[model.credential_env] ? { credential: environment[model.credential_env] } : {}),
        fetch: overrides.fetch,
      })
      : undefined;
    const generationService = createScenarioGenerationService(generationPort);
    const generation: GenerationCoordinatorPort = overrides.generation ?? {
      async generate(request) {
        const targeted = new Set(request.feedback.map(item => item.scenario_id));
        const generated = await generationService.generate({
          request: { ...request.request, requirement_ids: request.context.requirements.map(requirement => requirement.requirement_id) },
          context: request.context,
          current_scenarios: request.prior_scenarios,
          selected_scenarios: request.prior_scenarios.filter(scenario => targeted.has(scenario.scenario_id)),
          feedback: request.feedback,
        });
        return generated.ok
          ? { ok: true, value: { scenario_set_revision: generated.value.scenario_set_revision, scenarios: [...generated.value.scenarios], coverage: generated.value.coverage } }
          : { ok: false, error: { code: generated.error.code === 'provider_unavailable' ? 'provider_failure' : 'invalid_output', stage: 'generation', message: generated.error.message, retryable: generated.error.retryable, provider: generated.error.provider } };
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
    });
  }

  start(input: QaStartInput, requestedBy = 'umb-mcp') {
    const parsed = parseStartInput(input);
    this.#assertEnvironment(parsed.environment_id);
    const project = this.#identity(parsed.environment_id);
    const request = QaRunRequestSchema.parse({
      contract_version: 1,
      project,
      requirement_ids: [parsed.issue_key],
      source_refs: [],
      requested_by: requestedBy,
      requested_at: parsed.requested_at,
      idempotency_key: parsed.idempotency_key,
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

  #encodeCursor(project: QaProjectIdentity, runId: string, offset: number): string {
    const binding = createHash('sha256').update(`${project.project_id}\u0000${project.environment_id}\u0000${runId}`).digest('hex').slice(0, 24);
    return Buffer.from(JSON.stringify({ b: binding, o: offset }), 'utf8').toString('base64url');
  }

  #decodeCursor(cursor: string | undefined, project: QaProjectIdentity, runId: string): number {
    if (!cursor) return 0;
    try {
      const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
      const binding = createHash('sha256').update(`${project.project_id}\u0000${project.environment_id}\u0000${runId}`).digest('hex').slice(0, 24);
      if (value.b !== binding || !Number.isInteger(value.o) || (value.o as number) < 0) throw new Error();
      return value.o as number;
    } catch {
      throw new QaRuntimeError('invalid_input', 'QA page cursor is invalid or belongs to another run.');
    }
  }
}

class JiraAzureDevOpsCollector implements TicketCollectionPort {
  constructor(private readonly jira: JiraRestAdapter, private readonly ado?: AzureDevOpsPullRequestAdapter) {}

  async collect(input: { project: QaProjectIdentity; request: QaRunRequest }): Promise<QaStageResponse<{ requirement_sources: readonly RequirementTextSource[]; source_refs: readonly SourceRef[]; changed_symbols?: readonly string[] }>> {
    const issueKey = input.request.requirement_ids[0];
    if (!issueKey || input.request.requirement_ids.length !== 1 || !ISSUE_KEY.test(issueKey)) {
      return failedCollection('missing_source', 'QA start requires exactly one Jira issue key.');
    }
    try {
      const issue = await this.jira.getIssueResource(issueKey);
      const requirementSources: RequirementTextSource[] = jiraSources(issue);
      if (requirementSources.length === 0) return failedCollection('missing_source', 'Jira returned no description or configured acceptance-criteria field.');
      if (!this.ado) return failedCollection('no_merged_pull_request', 'Azure DevOps is not enabled as an allowed QA pull-request provider.');
      const discovery = await this.ado.discover({ project: input.project, jira_key: issueKey });
      if (discovery.ambiguous_references.length > 0) return failedCollection('conflicting_evidence', 'Azure DevOps returned ambiguous pull-request references for the Jira issue.');
      if (discovery.truncated) return failedCollection('conflicting_evidence', 'Azure DevOps pull-request discovery reached a configured limit; evidence is incomplete.');
      if (discovery.merged_pull_requests.length === 0) return failedCollection('no_merged_pull_request', 'No verified merged Azure DevOps pull request matched the exact Jira key.');
      const refs: SourceRef[] = [issue.source_ref];
      for (const pullRequest of discovery.merged_pull_requests) {
        const source = await this.ado.getSourceRefs({ project: input.project, pull_request_id: pullRequest.pull_request_id, revision: pullRequest.merge_revision });
        if (!source.ok) return failedCollection('provider_failure', source.error.message);
        refs.push(...source.value);
      }
      const sourceRefs = uniqueSourceRefs(refs);
      return { ok: true, value: { requirement_sources: requirementSources, source_refs: sourceRefs } };
    } catch (error) {
      return failedCollection('provider_failure', error instanceof Error ? error.message : 'QA source collection failed.');
    }
  }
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

function uniqueSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  return refs.filter(ref => {
    const key = `${ref.source_id}\u0000${ref.source_type}\u0000${ref.revision}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function failedCollection(code: 'missing_source' | 'no_merged_pull_request' | 'conflicting_evidence' | 'provider_failure', message: string): QaStageResponse<never> {
  return { ok: false, error: { code, stage: 'collection', message: message.slice(0, 1000), retryable: code === 'provider_failure', provider: code === 'provider_failure' ? 'source' : 'jira' } };
}

function parseStartInput(input: QaStartInput): QaStartInput {
  if (!input || typeof input !== 'object' || !ISSUE_KEY.test(input.issue_key) || !ID.test(input.environment_id)
    || typeof input.idempotency_key !== 'string' || input.idempotency_key.length < 1 || input.idempotency_key.length > 256) {
    throw new QaRuntimeError('invalid_input', 'Provide exactly one uppercase Jira issue key, environment ID, and idempotency key.');
  }
  if (typeof input.requested_at !== 'string' || !Number.isFinite(Date.parse(input.requested_at))) throw new QaRuntimeError('invalid_input', 'requested_at must be a valid timestamp and must be reused on retries.');
  const maxScenarios = input.max_scenarios ?? 50;
  const maxEvidenceChunks = input.max_evidence_chunks ?? 100;
  if (!Number.isInteger(maxScenarios) || maxScenarios < 1 || maxScenarios > 100 || !Number.isInteger(maxEvidenceChunks) || maxEvidenceChunks < 0 || maxEvidenceChunks > 500) {
    throw new QaRuntimeError('invalid_input', 'QA run limits are outside the supported bounds.');
  }
  return { ...input, max_scenarios: maxScenarios, max_evidence_chunks: maxEvidenceChunks };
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
