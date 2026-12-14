import { forgeExecutionCanRequest, forgeExecutionScope, hasForgeExecutionApproval } from './forge-execution.js';
import { ForgeQuestions } from './forge-generation.js';
import { assertForgeContextResponse, ForgeContextScopeSchema, forgeContextIdentity, type ForgeContextResponse, type ForgeContextScope } from './forge-context.js';
import { PlaywrightFollowupInput, PlaywrightFollowupReport, type PlaywrightFollowup } from './playwright-followup.js';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { ContextPackBuildResultSchema, type ContextPackBuildResult } from './context-pack-builder.js';
import {
  ContextPackSchema,
  CoverageReportSchema,
  DecisionSchema,
  ExecutionHandoffManifestSchema,
  ExecutionReferenceSchema,
  QaProjectIdentitySchema,
  QaRunLifecycleSchema,
  QaRunRequestSchema,
  ScenarioSchema,
  SourceRefSchema,
  validateExecutionHandoff,
  validateReviewDecision,
  type ContextPack,
  type CoverageReport,
  type Decision,
  type ExecutionHandoffManifest,
  type ExecutionReference,
  type QaProjectIdentity,
  type QaRunRequest,
  type Scenario,
  type SourceRef,
} from './contracts/index.js';

const MAX_STAGE_INPUT_BYTES = 1_000_000;
const MAX_STAGE_RESULT_BYTES = 20_000_000;
const MAX_LEASE_MS = 15 * 60_000;
const TERMINAL_GENERATION = new Set(['rejected', 'blocked', 'cancelled']);

export type QaGenerationStatus = 'generating' | 'awaiting_generation' | 'awaiting_review' | 'revising' | 'rejected' | 'approved_for_execution' | 'blocked' | 'cancelled';
export type QaExecutionStatus = 'not_started' | 'executing' | 'completed' | 'partial' | 'blocked' | 'cancelled';
export type QaTokenUsage = Readonly<Record<string, number>>;
export type QaStageDependency = { source_ref: SourceRef; content_hash: string };
export type QaRunLifecycle = { status: string; generation_status: QaGenerationStatus; execution_status: QaExecutionStatus };
export type QaRunSnapshot = {
  run_id: string;
  project: QaProjectIdentity;
  request: QaRunRequest;
  lifecycle: QaRunLifecycle;
  scenario_set_revision?: string;
  scenarios: Scenario[];
  coverage?: CoverageReport;
  summary: string;
  progress: Record<string, unknown>;
  token_usage: QaTokenUsage;
  failure?: unknown;
  cancel_requested: boolean;
  resumable: boolean;
  created_at: string;
  updated_at: string;
  finished_at?: string;
};
export type QaStartResult = { run_id: string; created: boolean; lifecycle: QaRunLifecycle };
export type QaStageWrite = {
  run_id: string;
  project: QaProjectIdentity;
  owner_id: string;
  stage: string;
  input: unknown;
  dependencies?: readonly QaStageDependency[];
  payload: unknown;
  token_usage?: QaTokenUsage;
};
export type QaStageResult = { payload: unknown; input_hash: string; payload_hash: string; reused: boolean; token_usage: QaTokenUsage };
export type QaScenarioSetWrite = {
  run_id: string;
  project: QaProjectIdentity;
  owner_id: string;
  scenario_set_revision: string;
  scenarios: readonly Scenario[];
  coverage: CoverageReport;
  summary?: string;
  token_usage?: QaTokenUsage;
};
export type QaScenarioSetResult = { created: boolean; manifest_hash: string; scenario_set_revision: string };
export type QaDecisionResult = { created: boolean; decision: Decision };
export type QaPassRecoveryInput = {
  run_id: string;
  execution_id: string;
  scenario_id: string;
  assertions: readonly { assertion_run_id: string; evidence_id: string }[];
};
export type QaExecutionResultInput = {
  request_id: string;
  scenario_id: string;
  outcome: 'passed' | 'failed' | 'blocked' | 'not_run';
  evidence_refs?: readonly ExecutionReference[];
  reason?: string;
};
export type QaXrayImportSnapshot = { status: 'in_flight' | 'completed' | 'ambiguous' | 'failed'; result?: unknown };
const QaExecutionResultInputSchema = z.object({
  request_id: z.string().min(1).max(256),
  scenario_id: z.string().min(1).max(128),
  outcome: z.enum(['passed', 'failed', 'blocked', 'not_run']),
  evidence_refs: z.array(ExecutionReferenceSchema).max(100).optional(),
  reason: z.string().max(2000).optional(),
}).strict();
export type QaExecutionAttemptSnapshot = {
  attempt_id: string;
  attempt_number: number;
  status: 'claimed' | 'interrupted' | 'completed' | 'partial' | 'blocked' | 'cancelled' | 'reconciled_retry';
  started_at: string;
  finished_at?: string;
  summary?: string;
  scenario_set_revision: string;
  selected_scenario_revisions: ExecutionHandoffManifest['selected_scenario_revisions'];
  results: QaExecutionResultInput[];
  playwright?: PlaywrightFollowup;
};
export type QaReportRunSnapshot = {
  run: QaRunSnapshot;
  latest_decision?: Decision;
  execution_attempts: QaExecutionAttemptSnapshot[];
};
export type QaExecutionClaim = { attempt_id: string; attempt_number: number; created: boolean; started_at: string; manifest: ExecutionHandoffManifest };
export type QaExecutionResolution = 'retry' | 'completed' | 'partial' | 'blocked' | 'cancelled';

export class QaPersistenceError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'QaPersistenceError';
  }
}

type QaRunRow = {
  project_id: string;
  environment_id: string;
  run_id: string;
  contract_version: number;
  idempotency_key: string;
  request_hash: string;
  request_json: string;
  generation_status: QaGenerationStatus;
  execution_status: QaExecutionStatus;
  current_scenario_set_revision: string | null;
  approved_decision_id: string | null;
  approved_scenario_ids_json: string;
  summary: string;
  coverage_json: string | null;
  failure_json: string | null;
  progress_json: string;
  token_usage_json: string;
  active_job_owner: string | null;
  owner_lease_expires_at: string | null;
  cancel_requested: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  host_generation_pending: number;
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value as Record<string, unknown>).sort()
      .map(key => JSON.stringify(key) + ':' + canonicalJson((value as Record<string, unknown>)[key]))
      .join(',') + '}';
  }
  const result = JSON.stringify(value);
  if (result === undefined) throw new QaPersistenceError('invalid_request', 'QA payload must be JSON serializable');
  return result;
}

function hashText(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashValue(value: unknown): string {
  return hashText(canonicalJson(value));
}

function boundedJson(value: unknown, maxBytes: number, label: string): string {
  const json = canonicalJson(value);
  if (Buffer.byteLength(json, 'utf8') > maxBytes) {
    throw new QaPersistenceError('capacity_exceeded', label + ' exceeds the local QA storage limit');
  }
  return json;
}

function parseJson<T>(json: string, label: string): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    throw new QaPersistenceError('internal_error', 'Stored ' + label + ' is invalid');
  }
}

function parseTokenUsage(input: unknown): QaTokenUsage {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new QaPersistenceError('invalid_request', 'Token usage must be a map of nonnegative integer counts');
  }
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) {
      throw new QaPersistenceError('invalid_request', 'Token usage must be a map of nonnegative integer counts');
    }
    result[key] = value;
  }
  return result;
}

function parseSourceRef(input: unknown): SourceRef {
  try {
    return SourceRefSchema.parse(input) as SourceRef;
  } catch {
    throw new QaPersistenceError('invalid_request', 'QA source reference is invalid');
  }
}

function lifecycle(row: Pick<QaRunRow, 'generation_status' | 'execution_status'> & Partial<Pick<QaRunRow, 'host_generation_pending'>>): QaRunLifecycle {
  const generationStatus = row.host_generation_pending === 1 ? 'awaiting_generation' : row.generation_status;
  const status = row.execution_status === 'not_started' ? generationStatus : row.execution_status;
  try {
    return QaRunLifecycleSchema.parse({
      status,
      generation_status: generationStatus,
      execution_status: row.execution_status,
    }) as QaRunLifecycle;
  } catch {
    throw new QaPersistenceError('internal_error', 'Stored QA run lifecycle is invalid');
  }
}

function isTerminal(row: QaRunRow): boolean {
  if (TERMINAL_GENERATION.has(row.generation_status) && row.execution_status === 'not_started') return true;
  return row.execution_status === 'completed' || row.execution_status === 'partial' || row.execution_status === 'cancelled';
}

function stableOwner(value: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new QaPersistenceError('invalid_request', 'QA job owner ID is invalid');
  }
  return value;
}

function compareProject(left: QaProjectIdentity, right: QaProjectIdentity): boolean {
  return left.project_id === right.project_id && left.environment_id === right.environment_id;
}

function ensureString(value: string, name: string, max: number): string {
  if (typeof value !== 'string' || !value.length || Buffer.byteLength(value, 'utf8') > max) {
    throw new QaPersistenceError('invalid_request', 'Invalid QA ' + name);
  }
  return value;
}

function normalizeDependencies(input: readonly QaStageDependency[] = []): Array<{ source_ref: SourceRef; content_hash: string }> {
  if (!Array.isArray(input) || input.length > 500) {
    throw new QaPersistenceError('capacity_exceeded', 'QA stage dependency count exceeds the contract limit');
  }
  const normalized = input.map(dependency => {
    const sourceRef = parseSourceRef(dependency?.source_ref);
    if (typeof dependency.content_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(dependency.content_hash)) {
      throw new QaPersistenceError('invalid_request', 'QA source content hash must be a SHA-256 digest');
    }
    return { source_ref: sourceRef, content_hash: dependency.content_hash.toLowerCase() };
  }).sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
  const seen = new Set<string>();
  for (const item of normalized) {
    const key = item.source_ref.source_type + '\\0' + item.source_ref.source_id;
    if (seen.has(key)) throw new QaPersistenceError('invalid_request', 'A QA stage can have only one revision per source ID');
    seen.add(key);
  }
  return normalized;
}

export class QaPersistence {
  readonly #database: Database.Database;
  readonly #projectId: string;
  readonly #now: () => Date;
  readonly #newId: () => string;

  constructor(database: Database.Database, projectId: string, options: { now?: () => Date; newId?: () => string } = {}) {
    this.#database = database;
    this.#projectId = projectId;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? randomUUID;
  }

  #nowIso(): string {
    const value = this.#now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new QaPersistenceError('internal_error', 'QA persistence clock returned an invalid time');
    }
    return value.toISOString();
  }

  #assertProject(projectInput: unknown): QaProjectIdentity {
    let project: QaProjectIdentity;
    try {
      project = QaProjectIdentitySchema.parse(projectInput) as QaProjectIdentity;
    } catch {
      throw new QaPersistenceError('invalid_request', 'QA project and environment identity is invalid');
    }
    if (project.project_id !== this.#projectId) {
      throw new QaPersistenceError('environment_mismatch', 'QA project does not match the active Store project');
    }
    return project;
  }

  #findRun(project: QaProjectIdentity, runId: string): QaRunRow {
    ensureString(runId, 'run ID', 128);
    const row = this.#database.prepare(
      'SELECT * FROM qa_runs WHERE project_id=? AND environment_id=? AND run_id=?',
    ).get(project.project_id, project.environment_id, runId) as QaRunRow | undefined;
    if (!row) throw new QaPersistenceError('not_found', 'QA run was not found in this project and environment');
    return row;
  }

  #forgeContextReceipt(scopeInput: ForgeContextScope) {
    const scope = ForgeContextScopeSchema.parse(scopeInput);
    const project = this.#assertProject(scope.project);
    const row = this.#findRun(project, scope.run_id);
    const request = QaRunRequestSchema.parse(JSON.parse(row.request_json));
    if ((request.forge_connector_id && request.forge_connector_id !== scope.connector_id)
        || request.github_project_issue || request.requirement_ids.length !== 1
        || request.requirement_ids[0] !== scope.jira_issue_key
        || request.azure_devops_work_item_id !== scope.azure_devops_work_item_id) {
      throw new QaPersistenceError('invalid_request', 'Forge context must match the exact tickets on the QA run');
    }
    const parameters = [project.project_id, project.environment_id, scope.run_id, scope.context_revision];
    const receipt = this.#database.prepare(`
      SELECT request_key,response_json FROM qa_forge_context
      WHERE project_id=? AND environment_id=? AND run_id=? AND context_revision=?
    `).get(...parameters) as { request_key: string; response_json: string } | undefined;
    if (receipt && receipt.request_key !== forgeContextIdentity(scope)) {
      throw new QaPersistenceError('conflict', 'Forge context revision already belongs to a different request');
    }
    return { scope, parameters, receipt, row };
  }

  listForgeRuns(projectInput: unknown): { run_id: string; issue_key: string; created_at: string }[] {
    const project = this.#assertProject(projectInput);
    return this.#database.prepare(`
      SELECT run_id,json_extract(request_json,'$.requirement_ids[0]') AS issue_key,created_at
      FROM qa_runs WHERE project_id=? AND environment_id=? AND json_type(request_json,'$.forge_connector_id')='text'
      ORDER BY created_at DESC, run_id DESC LIMIT 15
    `).all(project.project_id, project.environment_id) as { run_id: string; issue_key: string; created_at: string }[];
  }

  recordForgeQuestions(projectInput: unknown, runId: string, revision: string, input: unknown): number {
    const project = this.#assertProject(projectInput);
    const texts = ForgeQuestions.parse(input);
    return this.#database.transaction(() => {
      const run = this.getRun(project, runId);
      if (!run.request.forge_connector_id || run.lifecycle.generation_status !== 'awaiting_generation' || run.cancel_requested) {
        throw new QaPersistenceError('invalid_state', 'This Forge run is not accepting agent questions.');
      }
      if (this.readStageResult(project, runId, 'context_pack')?.payload_hash !== revision) {
        throw new QaPersistenceError('stale_revision', 'Agent questions refer to a stale context revision.');
      }
      const prior = run.progress['forge_agent_questions'] as { revision?: string; texts?: string[] } | undefined;
      const merged = [...new Set([...(prior?.revision === revision ? prior.texts ?? [] : []), ...texts])];
      if (merged.length > 5) throw new QaPersistenceError('capacity_exceeded', 'This context revision already has five clarification questions.');
      const progress = { ...run.progress, forge_agent_questions: { revision, texts: merged } };
      this.#database.prepare('UPDATE qa_runs SET progress_json=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?')
        .run(boundedJson(progress, 50_000, 'QA progress'), this.#nowIso(), project.project_id, project.environment_id, runId);
      return merged.length;
    }).immediate();
  }

  saveForgeOperatorResponse(projectInput: unknown, runId: string, questionKey: string, answer: string): void {
    const project = this.#assertProject(projectInput);
    if (!/^[a-f0-9]{64}$/.test(questionKey) || !answer.trim() || answer.length > 500) {
      throw new QaPersistenceError('invalid_request', 'The question or response is invalid');
    }
    this.#database.transaction(() => {
      const row = this.#findRun(project, runId);
      const request = QaRunRequestSchema.parse(JSON.parse(row.request_json));
      if (!request.forge_connector_id || row.cancel_requested || row.execution_status !== 'not_started'
        || row.generation_status === 'approved_for_execution' || row.generation_status === 'rejected') {
        throw new QaPersistenceError('invalid_state', 'This QA run is no longer accepting responses');
      }
      const progress = JSON.parse(row.progress_json) as Record<string, unknown>;
      const existing = progress.forge_operator_responses as Record<string, string> | undefined;
      if (Object.keys(existing ?? {}).length >= 30 && !existing?.[questionKey]) {
        throw new QaPersistenceError('capacity_exceeded', 'This run has reached its saved response limit');
      }
      progress.forge_operator_responses = { ...existing, [questionKey]: answer.trim() };
      this.#database.prepare('UPDATE qa_runs SET progress_json=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?')
        .run(boundedJson(progress, 50_000, 'QA progress'), this.#nowIso(), project.project_id, project.environment_id, runId);
    }).immediate();
  }

  getForgeContext(scopeInput: ForgeContextScope): ForgeContextResponse | null {
    const { scope, receipt } = this.#forgeContextReceipt(scopeInput);
    return receipt ? assertForgeContextResponse(scope, JSON.parse(receipt.response_json)) : null;
  }

  recordForgeContext(scopeInput: ForgeContextScope, candidate: unknown): ForgeContextResponse {
    return this.#database.transaction(() => {
      const { scope, parameters, receipt, row } = this.#forgeContextReceipt(scopeInput);
      if (row.cancel_requested || row.execution_status !== 'not_started'
          || !['generating', 'awaiting_generation', 'revising'].includes(row.generation_status)) {
        throw new QaPersistenceError('invalid_state', 'QA run no longer accepts Forge context');
      }
      const previous = receipt ? assertForgeContextResponse(scope, JSON.parse(receipt.response_json)) : undefined;
      const next = assertForgeContextResponse(scope, candidate, previous?.correlation_id);
      if (previous?.status === 'ready' || (previous?.status === 'failed' && previous.errors.every(error => !error.retryable))) {
        return previous;
      }
      // A late gather reply must not overwrite an already-correlated status.
      this.#database.prepare(`
        INSERT INTO qa_forge_context(project_id,environment_id,run_id,context_revision,request_key,response_json)
        VALUES(?,?,?,?,?,?) ON CONFLICT(project_id,environment_id,run_id,context_revision)
        DO UPDATE SET response_json=excluded.response_json
      `).run(...parameters, next.idempotency_key, JSON.stringify(next));
      return next;
    }).immediate();
  }

  #readCurrentScenarioSet(project: QaProjectIdentity, row: QaRunRow): { revision: string; scenarios: Scenario[]; coverage: CoverageReport; manifest_hash: string } {
    if (!row.current_scenario_set_revision) throw new QaPersistenceError('invalid_state', 'QA run has no scenario revision to review');
    const set = this.#database.prepare(
      'SELECT manifest_hash,manifest_json,coverage_json FROM qa_scenario_sets WHERE project_id=? AND environment_id=? AND run_id=? AND scenario_set_revision=?',
    ).get(project.project_id, project.environment_id, row.run_id, row.current_scenario_set_revision) as { manifest_hash: string; manifest_json: string; coverage_json: string } | undefined;
    if (!set) throw new QaPersistenceError('internal_error', 'Current QA scenario revision is missing');
    const manifest = parseJson<{ scenarios: unknown[] }>(set.manifest_json, 'scenario set');
    const scenarios = manifest.scenarios.map(item => ScenarioSchema.parse(item) as Scenario);
    const coverage = CoverageReportSchema.parse(parseJson(set.coverage_json, 'coverage report')) as CoverageReport;
    return { revision: row.current_scenario_set_revision, scenarios, coverage, manifest_hash: set.manifest_hash };
  }

  startRun(input: unknown): QaStartResult {
    let request: QaRunRequest;
    try {
      request = QaRunRequestSchema.parse(input) as QaRunRequest;
    } catch {
      throw new QaPersistenceError('invalid_request', 'QA run request does not match contract v1');
    }
    const project = this.#assertProject(request.project);
    const requestJson = boundedJson(request, 4_000_000, 'QA run request');
    const requestHash = hashText(requestJson);
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const existing = this.#database.prepare(
        'SELECT run_id,request_hash,generation_status,execution_status FROM qa_runs WHERE project_id=? AND environment_id=? AND idempotency_key=?',
      ).get(project.project_id, project.environment_id, request.idempotency_key) as { run_id: string; request_hash: string; generation_status: QaGenerationStatus; execution_status: QaExecutionStatus } | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash) throw new QaPersistenceError('conflict', 'QA start idempotency key was already used with a different request');
        return { run_id: existing.run_id, created: false, lifecycle: lifecycle(existing) };
      }
      const runId = this.#newId();
      const progress = { stage: 'queued', completed: 0, total: 0, resumed: false };
      this.#database.prepare(
        'INSERT INTO qa_runs(project_id,environment_id,run_id,contract_version,idempotency_key,request_hash,request_json,generation_status,execution_status,summary,progress_json,token_usage_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(
        project.project_id, project.environment_id, runId, request.contract_version, request.idempotency_key,
        requestHash, requestJson, 'generating', 'not_started', 'QA run accepted.', canonicalJson(progress),
        '{}', now, now,
      );
      for (const sourceRef of request.source_refs) {
        const refJson = canonicalJson(sourceRef);
        this.#insertRunSource(project, runId, sourceRef, hashText(refJson), now);
      }
      return { run_id: runId, created: true, lifecycle: lifecycle({ generation_status: 'generating', execution_status: 'not_started' }) };
    }).immediate();
  }

  getRun(projectInput: unknown, runId: string): QaRunSnapshot {
    const project = this.#assertProject(projectInput);
    const row = this.#findRun(project, runId);
    let scenarios: Scenario[] = [];
    let coverage: CoverageReport | undefined;
    if (row.current_scenario_set_revision) {
      const set = this.#readCurrentScenarioSet(project, row);
      scenarios = set.scenarios;
      coverage = set.coverage;
    }
    const request = QaRunRequestSchema.parse(parseJson(row.request_json, 'QA run request')) as QaRunRequest;
    const progress = parseJson<Record<string, unknown>>(row.progress_json, 'QA run progress');
    const tokenUsage = parseTokenUsage(parseJson(row.token_usage_json, 'QA token usage'));
    const failure = row.failure_json === null ? undefined : parseJson(row.failure_json, 'QA run failure');
    return {
      run_id: row.run_id,
      project,
      request,
      lifecycle: lifecycle(row),
      ...(row.current_scenario_set_revision ? { scenario_set_revision: row.current_scenario_set_revision } : {}),
      scenarios,
      ...(coverage ? { coverage } : {}),
      summary: row.summary,
      progress,
      token_usage: tokenUsage,
      ...(failure === undefined ? {} : { failure }),
      cancel_requested: row.cancel_requested === 1,
      resumable: row.host_generation_pending !== 1 && (row.generation_status === 'generating' || row.generation_status === 'revising') && row.active_job_owner === null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      ...(row.finished_at ? { finished_at: row.finished_at } : {}),
    };
  }

  /** Resolve a durable start idempotency key inside one project/environment. */
  getRunByIdempotencyKey(projectInput: unknown, idempotencyKeyInput: string): QaRunSnapshot | null {
    const project = this.#assertProject(projectInput);
    const idempotencyKey = ensureString(idempotencyKeyInput, 'idempotency key', 256);
    const row = this.#database.prepare(
      'SELECT run_id FROM qa_runs WHERE project_id=? AND environment_id=? AND idempotency_key=?',
    ).get(project.project_id, project.environment_id, idempotencyKey) as { run_id: string } | undefined;
    return row ? this.getRun(project, row.run_id) : null;
  }

  getGitHubPublication(projectInput: unknown, runId: string, attemptId: string): { body_sha256: string; comment_id: number | null } | undefined {
    const project = this.#assertProject(projectInput);
    return this.#database.prepare('SELECT body_sha256,comment_id FROM qa_github_publications WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?')
      .get(project.project_id, project.environment_id, runId, attemptId) as { body_sha256: string; comment_id: number | null } | undefined;
  }

  claimGitHubPublication(projectInput: unknown, runId: string, attemptId: string, digest: string): boolean {
    const project = this.#assertProject(projectInput);
    return this.#database.prepare('INSERT INTO qa_github_publications(project_id,environment_id,run_id,attempt_id,body_sha256) VALUES (?,?,?,?,?) ON CONFLICT(project_id,environment_id,run_id,attempt_id) DO NOTHING')
      .run(project.project_id, project.environment_id, runId, attemptId, digest).changes === 1;
  }

  completeGitHubPublication(projectInput: unknown, runId: string, attemptId: string, digest: string, id: number): void {
    const project = this.#assertProject(projectInput);
    this.#database.prepare('UPDATE qa_github_publications SET comment_id=? WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND body_sha256=? AND comment_id IS NULL')
      .run(id, project.project_id, project.environment_id, runId, attemptId, digest);
  }

  releaseRejectedGitHubPublication(projectInput: unknown, runId: string, attemptId: string, digest: string): void {
    const project = this.#assertProject(projectInput);
    this.#database.prepare('DELETE FROM qa_github_publications WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND body_sha256=? AND comment_id IS NULL')
      .run(project.project_id, project.environment_id, runId, attemptId, digest);
  }

  jiraTestIssue(projectInput: unknown, runId: string, destination: string, scenarioId: string) {
    const project = this.#assertProject(projectInput);
    return this.#database.prepare(`SELECT issue_type_id,issue_key FROM qa_jira_test_issues
      WHERE project_id=? AND environment_id=? AND run_id=? AND destination=? AND scenario_id=?`)
      .get(project.project_id, project.environment_id, runId, destination, scenarioId) as { issue_type_id: string; issue_key: string | null } | undefined;
  }

  claimJiraTestIssue(projectInput: unknown, runId: string, destination: string, scenarioId: string, issueTypeId: string): boolean {
    const project = this.#assertProject(projectInput);
    return this.#database.prepare(`INSERT INTO qa_jira_test_issues(project_id,environment_id,run_id,destination,scenario_id,issue_type_id)
      VALUES(?,?,?,?,?,?) ON CONFLICT(project_id,environment_id,run_id,destination,scenario_id) DO NOTHING`)
      .run(project.project_id, project.environment_id, runId, destination, scenarioId, issueTypeId).changes === 1;
  }

  settleJiraTestIssue(projectInput: unknown, runId: string, destination: string, scenarioId: string, issueTypeId: string, issueKey: string | null): void {
    const project = this.#assertProject(projectInput);
    const where = 'WHERE project_id=? AND environment_id=? AND run_id=? AND destination=? AND scenario_id=? AND issue_type_id=? AND issue_key IS NULL';
    const keys = [project.project_id, project.environment_id, runId, destination, scenarioId, issueTypeId];
    if (issueKey) this.#database.prepare('UPDATE qa_jira_test_issues SET issue_key=? ' + where).run(issueKey, ...keys);
    else this.#database.prepare('DELETE FROM qa_jira_test_issues ' + where).run(...keys);
  }

  getXrayImport(projectInput: unknown, runId: string, revision: string, selectionHash: string): QaXrayImportSnapshot | null {
    const project = this.#assertProject(projectInput);
    const row = this.#database.prepare('SELECT status,result_json FROM qa_xray_imports WHERE project_id=? AND environment_id=? AND run_id=? AND scenario_set_revision=? AND selection_hash=?')
      .get(project.project_id, project.environment_id, runId, revision, selectionHash) as { status: QaXrayImportSnapshot['status']; result_json: string | null } | undefined;
    return row ? { status: row.status, ...(row.result_json ? { result: parseJson(row.result_json, 'Xray import result') } : {}) } : null;
  }

  beginXrayImport(projectInput: unknown, runId: string, revisionInput: string, selectionHashInput: string): boolean {
    const project = this.#assertProject(projectInput);
    const revision = ensureString(revisionInput, 'Xray scenario-set revision', 256);
    const selectionHash = ensureString(selectionHashInput, 'Xray selection hash', 64);
    if (!/^[a-f0-9]{64}$/.test(selectionHash)) throw new QaPersistenceError('invalid_request', 'Xray selection hash is invalid');
    return this.#database.transaction(() => {
      const run = this.#findRun(project, runId);
      if (run.current_scenario_set_revision !== revision || run.host_generation_pending === 1 || run.generation_status !== 'awaiting_review') {
        throw new QaPersistenceError('stale_revision', 'Xray import requires the current validated QA scenario revision');
      }
      const inserted = this.#database.prepare("INSERT OR IGNORE INTO qa_xray_imports(project_id,environment_id,run_id,scenario_set_revision,selection_hash,status,created_at,updated_at) VALUES(?,?,?,?,?,'in_flight',?,?)")
        .run(project.project_id, project.environment_id, runId, revision, selectionHash, this.#nowIso(), this.#nowIso()).changes;
      if (inserted === 0) {
        const retried = this.#database.prepare("UPDATE qa_xray_imports SET status='in_flight',result_json=NULL,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND scenario_set_revision=? AND selection_hash=? AND status='failed'")
          .run(this.#nowIso(), project.project_id, project.environment_id, runId, revision, selectionHash).changes;
        return retried === 1;
      }
      return inserted === 1;
    }).immediate();
  }

  finishXrayImport(projectInput: unknown, runId: string, revision: string, selectionHash: string, status: 'completed' | 'ambiguous' | 'failed', result: unknown): void {
    const project = this.#assertProject(projectInput);
    const json = boundedJson(result, 200_000, 'Xray import result');
    const changed = this.#database.prepare('UPDATE qa_xray_imports SET status=?,result_json=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND scenario_set_revision=? AND selection_hash=? AND status=\'in_flight\'')
      .run(status, json, this.#nowIso(), project.project_id, project.environment_id, runId, revision, selectionHash).changes;
    if (changed !== 1) throw new QaPersistenceError('invalid_state', 'Xray import outcome is no longer writable');
  }

  listStudioHistory(projectInput: unknown, query: { key: string; status: string; offset: number }) {
    const project = this.#assertProject(projectInput);
    const rows = this.#database.prepare(`
      SELECT run_id, execution_status, created_at, updated_at,
             json_extract(request_json, '$.requirement_ids') AS keys_json,
             json_extract(request_json, '$.github_project_issue.repository') AS gh_repo,
             json_extract(request_json, '$.github_project_issue.number') AS gh_number
      FROM qa_runs AS q
      WHERE project_id=@project AND environment_id=@environment
        AND EXISTS (SELECT 1 FROM qa_execution_attempts AS a WHERE a.project_id=q.project_id
          AND a.environment_id=q.environment_id AND a.run_id=q.run_id)
        AND (@status='' OR execution_status=@status)
        AND (@key='' OR instr(upper(run_id), @key)>0
          OR instr(upper(json_extract(request_json, '$.github_project_issue.repository') || '#' ||
            json_extract(request_json, '$.github_project_issue.number')), @key)>0 OR EXISTS (
          SELECT 1 FROM json_each(q.request_json, '$.requirement_ids') WHERE instr(upper(value), @key)>0))
      ORDER BY created_at DESC, run_id DESC LIMIT 26 OFFSET @offset
    `).all({ project: project.project_id, environment: project.environment_id, ...query }) as Array<{
      run_id: string; execution_status: QaExecutionStatus; created_at: string; updated_at: string; keys_json: string; gh_repo: string | null; gh_number: number | null;
    }>;
    return { runs: rows.slice(0, 25).map(({ keys_json, gh_repo, gh_number, ...row }) => ({ ...row, issue_keys: gh_repo && gh_number ? [gh_repo + '#' + gh_number] : JSON.parse(keys_json) as string[] })),
      has_more: rows.length > 25 };
  }

  recordPlaywrightFollowup(projectInput: unknown, input: z.infer<typeof PlaywrightFollowupInput>, sessionId: string): { reused: boolean } {
    const project = this.#assertProject(projectInput);
    const parsed = PlaywrightFollowupInput.safeParse(input);
    if (!parsed.success) throw new QaPersistenceError('invalid_request', 'Playwright follow-up metadata is invalid.');
    const { run_id, execution_id, report } = parsed.data;
    return this.#database.transaction(() => {
      const scope = [project.project_id, project.environment_id, run_id, execution_id];
      const row = this.#database.prepare('SELECT owner_id,status,finished_at,playwright_followup_json FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?')
        .get(...scope) as { owner_id: string; status: string; finished_at: string | null; playwright_followup_json: string | null } | undefined;
      if (!row) throw new QaPersistenceError('not_found', 'This QA attempt does not belong to the selected project, environment and run.');
      if (row.owner_id !== sessionId) throw new QaPersistenceError('unauthorized', 'Record Playwright follow-up from the MCP session that executed this attempt.');
      if (!row.finished_at || !['completed', 'partial', 'blocked'].includes(row.status)) {
        throw new QaPersistenceError('invalid_state', 'Record Playwright follow-up only after this QA attempt finishes.');
      }
      const resultRows = this.#database.prepare('SELECT result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?')
        .all(...scope) as { result_json: string }[];
      const passed = new Set(resultRows.map(item => QaExecutionResultInputSchema.parse(JSON.parse(item.result_json))).filter(item => item.outcome === 'passed').map(item => item.scenario_id));
      if (report.status === 'generated') {
        const paths = new Set<string>();
        for (const file of report.files) {
          if (paths.has(file.path.toLowerCase()) || new Set(file.scenario_ids).size !== file.scenario_ids.length) {
            throw new QaPersistenceError('invalid_request', 'List each Playwright file and its scenario IDs only once.');
          }
          paths.add(file.path.toLowerCase());
          if (file.scenario_ids.some(id => !passed.has(id))) throw new QaPersistenceError('invalid_reference', 'Playwright files may cite only scenarios recorded as passed in this attempt.');
        }
        report.files = report.files.map(file => ({ ...file, scenario_ids: [...file.scenario_ids].sort() })).sort((a, b) => a.path.localeCompare(b.path));
      } else if (report.reason === 'no_passing_scenarios' && passed.size) {
        throw new QaPersistenceError('invalid_request', 'This attempt does have passing scenarios.');
      }
      const json = boundedJson(report, 32_000, 'Playwright follow-up');
      if (row.playwright_followup_json === json) return { reused: true };
      if (row.playwright_followup_json !== null) throw new QaPersistenceError('conflict', 'A different Playwright follow-up is already recorded for this attempt.');
      this.#database.prepare('UPDATE qa_execution_attempts SET playwright_followup_json=? WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?')
        .run(json, ...scope);
      return { reused: false };
    }).immediate();
  }

  getClaimedScreenshotTicket(projectInput:unknown,sessionId:string):string|undefined {
    if(!sessionId)return undefined;
    const project=this.#assertProject(projectInput);
    const rows=this.#database.prepare(`SELECT r.request_json FROM qa_runs r JOIN qa_execution_attempts a
      ON a.project_id=r.project_id AND a.environment_id=r.environment_id AND a.run_id=r.run_id
      WHERE r.project_id=? AND r.environment_id=? AND a.owner_id=? AND a.status='claimed'
      AND r.execution_status='executing' AND r.cancel_requested=0 LIMIT 2`)
      .all(project.project_id,project.environment_id,sessionId) as Array<{request_json:string}>;
    if(rows.length!==1)return undefined;
    const request=QaRunRequestSchema.parse(parseJson(rows[0]!.request_json,'QA run request')) as QaRunRequest;
    const gh=request.github_project_issue;
    if(gh)return gh.repository+'#'+gh.number;
    return request.requirement_ids.length===1?request.requirement_ids[0]:undefined;
  }

  getStudioHistoryRun(projectInput: unknown, runId: string) {
    const project = this.#assertProject(projectInput);
    const scope = [project.project_id, project.environment_id, runId];
    return this.#database.transaction(() => {
      const { run, execution_attempts } = this.getReportSnapshot(project, runId);
      if (!execution_attempts.length) throw new QaPersistenceError('not_found', 'No execution history for this run.');
      const sourceRows = this.#database.prepare(`SELECT source_ref_json FROM qa_run_sources
        WHERE project_id=? AND environment_id=? AND run_id=? AND source_type='implementation'
        ORDER BY recorded_at DESC, source_id LIMIT 250`).all(...scope) as { source_ref_json: string }[];
      const owners = this.#database.prepare(`SELECT attempt_id, owner_id FROM qa_execution_attempts
        WHERE project_id=? AND environment_id=? AND run_id=?`).all(...scope) as { attempt_id: string; owner_id: string }[];
      const ownerByAttempt = new Map(owners.map(row => [row.attempt_id, row]));
      const scenarioTitle = this.#database.prepare(`SELECT json_extract(scenario_json, '$.title') AS title FROM qa_scenarios
        WHERE project_id=? AND environment_id=? AND run_id=? AND scenario_id=? AND revision=?`);
      const imports = this.#database.prepare(`SELECT status, result_json, updated_at FROM qa_xray_imports
        WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY updated_at DESC, selection_hash LIMIT 25`
      ).all(...scope) as Array<{ status: string; result_json: string | null; updated_at: string }>;
      return {
        issue_keys: run.request.requirement_ids,
        github_project_issue: run.request.github_project_issue,
        work_item_id: run.request.azure_devops_work_item_id,
        sources: [...run.request.source_refs, ...sourceRows.map(row => SourceRefSchema.parse(JSON.parse(row.source_ref_json)))],
        xray_imports: imports,
        attempts: execution_attempts.map(attempt => {
          const results = new Map(attempt.results.map(result => [result.scenario_id, result.outcome]));
          return {
            attempt_id: attempt.attempt_id, attempt_number: attempt.attempt_number, status: attempt.status,
            started_at: attempt.started_at, finished_at: attempt.finished_at,
            owner_id: ownerByAttempt.get(attempt.attempt_id)?.owner_id,
            playwright: attempt.playwright,
            scenarios: attempt.selected_scenario_revisions.map(scenario => ({
              scenario_id: scenario.scenario_id,
              title: (scenarioTitle.get(...scope, scenario.scenario_id, scenario.revision) as { title: string } | undefined)?.title ?? scenario.scenario_id,
              outcome: results.get(scenario.scenario_id) ?? 'not_run',
            })),
          };
        }).reverse(),
      };
    })();
  }

  /** Read one consistent, project-scoped report snapshot without exposing ContextPack evidence. */
  getReportSnapshot(projectInput: unknown, runId: string): QaReportRunSnapshot {
    const project = this.#assertProject(projectInput);
    return this.#database.transaction(() => {
      const run = this.getRun(project, runId);
      const latestDecision = this.getLatestDecision(project, runId) ?? undefined;
      const attempts = this.#database.prepare(
        'SELECT attempt_id,attempt_number,status,started_at,finished_at,summary,manifest_json,playwright_followup_json FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY attempt_number ASC',
      ).all(project.project_id, project.environment_id, runId) as Array<{
        attempt_id: string;
        attempt_number: number;
        status: QaExecutionAttemptSnapshot['status'];
        started_at: string;
        finished_at: string | null;
        summary: string | null;
        manifest_json: string;
        playwright_followup_json: string | null;
      }>;
      const resultRows = this.#database.prepare(
        'SELECT attempt_id,result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY created_at ASC,request_id ASC',
      ).all(project.project_id, project.environment_id, runId) as Array<{ attempt_id: string; result_json: string }>;
      const resultsByAttempt = new Map<string, QaExecutionResultInput[]>();
      for (const row of resultRows) {
        let result: QaExecutionResultInput;
        try {
          result = QaExecutionResultInputSchema.parse(parseJson(row.result_json, 'QA execution result')) as QaExecutionResultInput;
        } catch {
          throw new QaPersistenceError('internal_error', 'Stored QA execution result is invalid');
        }
        for (const reference of result.evidence_refs ?? []) {
          if (!compareProject(reference.project, project)) throw new QaPersistenceError('environment_mismatch', 'Stored QA execution evidence belongs to a different project or environment');
        }
        const items = resultsByAttempt.get(row.attempt_id) ?? [];
        items.push(result);
        resultsByAttempt.set(row.attempt_id, items);
      }
      const executionAttempts = attempts.map(attempt => {
        let manifest: ExecutionHandoffManifest;
        try {
          manifest = ExecutionHandoffManifestSchema.parse(parseJson(attempt.manifest_json, 'execution handoff')) as ExecutionHandoffManifest;
        } catch {
          throw new QaPersistenceError('internal_error', 'Stored QA execution handoff is invalid');
        }
        if (manifest.run_id !== runId || !compareProject(manifest.project, project)) throw new QaPersistenceError('environment_mismatch', 'Stored QA execution handoff belongs to a different project or run');
        return {
          attempt_id: attempt.attempt_id,
          attempt_number: attempt.attempt_number,
          status: attempt.status,
          started_at: attempt.started_at,
          ...(attempt.finished_at ? { finished_at: attempt.finished_at } : {}),
          ...(attempt.summary ? { summary: attempt.summary } : {}),
          scenario_set_revision: manifest.scenario_set_revision,
          selected_scenario_revisions: manifest.selected_scenario_revisions,
          results: resultsByAttempt.get(attempt.attempt_id) ?? [],
          ...(attempt.playwright_followup_json ? { playwright: readPlaywrightFollowup(attempt.playwright_followup_json) } : {}),
        };
      });
      return { run, ...(latestDecision ? { latest_decision: latestDecision } : {}), execution_attempts: executionAttempts };
    })();
  }

  /** Recollect same-run inputs without touching a validated scenario set or execution. */
  queueContextRefresh(projectInput: unknown, runId: string, requestIdInput: string): boolean {
    const project = this.#assertProject(projectInput);
    const requestId = ensureString(requestIdInput, 'context refresh request ID', 256);
    return this.#database.transaction(() => {
      const row = this.#findRun(project, runId);
      const progress = parseJson(row.progress_json, 'QA progress') as Record<string, unknown>;
      if (progress.context_refresh_request_id === requestId) return false;
      if (row.active_job_owner || row.cancel_requested || row.current_scenario_set_revision ||
          row.execution_status !== 'not_started' || (row.host_generation_pending !== 1 && row.generation_status !== 'blocked')) {
        throw new QaPersistenceError('invalid_state', 'Only a blocked or context-ready QA run with no validated scenarios can refresh its context.');
      }
      const next = canonicalJson({ stage: 'queued', completed: 0, total: 0, resumed: false,
        context_refresh_id: randomUUID(), context_refresh_request_id: requestId });
      const now = this.#nowIso();
      this.#database.prepare(
        "UPDATE qa_run_stages SET status='invalidated' WHERE project_id=? AND environment_id=? AND run_id=? AND status='current'",
      ).run(project.project_id, project.environment_id, runId);
      this.#database.prepare(
        "UPDATE qa_runs SET generation_status='generating',host_generation_pending=0,progress_json=?,summary='QA context refresh queued.',failure_json=NULL,finished_at=NULL,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?",
      ).run(next, now, project.project_id, project.environment_id, runId);
      this.#refreshRunTokenUsage(project, runId);
      return true;
    }).immediate();
  }

  claimGeneration(projectInput: unknown, runId: string, ownerInput: string, leaseMs = 60_000): { claimed: boolean; owner_id: string; lease_expires_at: string } {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > MAX_LEASE_MS) throw new QaPersistenceError('invalid_request', 'QA generation lease is outside the allowed range');
    const now = this.#now();
    const nowIso = now.toISOString();
    const expiry = new Date(now.getTime() + leaseMs).toISOString();
    return this.#database.transaction(() => {
      const row = this.#findRun(project, runId);
      if (row.host_generation_pending === 1 || row.execution_status !== 'not_started' ||
        !['generating', 'revising', 'approved_for_execution'].includes(row.generation_status)) {
        throw new QaPersistenceError('invalid_state', 'QA run is not eligible for generation work');
      }
      if (row.active_job_owner && row.active_job_owner !== owner && row.owner_lease_expires_at && row.owner_lease_expires_at > nowIso) {
        throw new QaPersistenceError('active_owner_conflict', 'QA generation is owned by another active worker');
      }
      const claimed = row.active_job_owner !== owner;
      const restartingApproved = row.generation_status === 'approved_for_execution';
      this.#database.prepare(
        'UPDATE qa_runs SET generation_status=CASE WHEN ? THEN \'revising\' ELSE generation_status END,approved_decision_id=CASE WHEN ? THEN NULL ELSE approved_decision_id END,approved_scenario_ids_json=CASE WHEN ? THEN \'[]\' ELSE approved_scenario_ids_json END,active_job_owner=?,owner_lease_expires_at=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
      ).run(restartingApproved ? 1 : 0, restartingApproved ? 1 : 0, restartingApproved ? 1 : 0, owner, expiry, nowIso, project.project_id, project.environment_id, runId);
      return { claimed, owner_id: owner, lease_expires_at: expiry };
    }).immediate();
  }

  markAwaitingHostGeneration(projectInput: unknown, runId: string, ownerInput: string): void {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    const changed = this.#database.prepare(
      "UPDATE qa_runs SET host_generation_pending=1,generation_status='generating',active_job_owner=NULL,owner_lease_expires_at=NULL,summary='QA context is ready for host scenario generation.',finished_at=NULL,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND active_job_owner=? AND execution_status='not_started' AND generation_status IN ('generating','revising')",
    ).run(this.#nowIso(), project.project_id, project.environment_id, runId, owner).changes;
    if (changed !== 1) throw new QaPersistenceError('active_owner_conflict', 'QA run could not be handed to host scenario generation');
  }

  renewGenerationLease(projectInput: unknown, runId: string, ownerInput: string, leaseMs = 60_000): string {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > MAX_LEASE_MS) throw new QaPersistenceError('invalid_request', 'QA generation lease is outside the allowed range');
    const now = this.#now();
    const expiry = new Date(now.getTime() + leaseMs).toISOString();
    const changed = this.#database.prepare(
      'UPDATE qa_runs SET owner_lease_expires_at=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND active_job_owner=? AND generation_status IN (\'generating\',\'revising\') AND execution_status=\'not_started\'',
    ).run(expiry, now.toISOString(), project.project_id, project.environment_id, runId, owner).changes;
    if (changed !== 1) throw new QaPersistenceError('active_owner_conflict', 'QA generation lease is not owned by this worker');
    return expiry;
  }

  releaseGeneration(projectInput: unknown, runId: string, ownerInput: string): boolean {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    return this.#database.prepare(
      'UPDATE qa_runs SET active_job_owner=NULL,owner_lease_expires_at=NULL,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND active_job_owner=?',
    ).run(this.#nowIso(), project.project_id, project.environment_id, runId, owner).changes === 1;
  }

  updateProgress(projectInput: unknown, runId: string, ownerInput: string, progressInput: unknown): void {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    if (!progressInput || typeof progressInput !== 'object' || Array.isArray(progressInput)) throw new QaPersistenceError('invalid_request', 'QA progress must be an object');
    const progress = progressInput as Record<string, unknown>;
    if (typeof progress.stage !== 'string' || progress.stage.length > 64 ||
      !Number.isSafeInteger(progress.completed) || (progress.completed as number) < 0 ||
      !Number.isSafeInteger(progress.total) || (progress.total as number) < 0 ||
      (progress.completed as number) > (progress.total as number)) {
      throw new QaPersistenceError('invalid_request', 'QA progress counters are invalid');
    }
    const { context_refresh_id: _ignoredId, context_refresh_request_id: _ignoredRequest, ...counters } = progress;
    const json = boundedJson(counters, 20_000, 'QA progress');
    const now = this.#nowIso();
    const changed = this.#database.prepare(
      'UPDATE qa_runs SET progress_json=json_patch(progress_json,?),updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND active_job_owner=? AND generation_status IN (\'generating\',\'revising\') AND execution_status=\'not_started\'',
    ).run(json, now, project.project_id, project.environment_id, runId, owner).changes;
    if (changed !== 1) throw new QaPersistenceError('active_owner_conflict', 'QA progress update is not owned by this worker');
  }

  requestCancel(projectInput: unknown, runId: string): boolean {
    const project = this.#assertProject(projectInput);
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const row = this.#findRun(project, runId);
      if (isTerminal(row)) return false;
      const changed = this.#database.prepare(
        'UPDATE qa_runs SET cancel_requested=1,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND cancel_requested=0',
      ).run(now, project.project_id, project.environment_id, runId).changes;
      return changed === 1;
    }).immediate();
  }

  finishGeneration(projectInput: unknown, runId: string, ownerInput: string, outcome: 'blocked' | 'cancelled', summaryInput: string, failure?: unknown): void {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    if (outcome !== 'blocked' && outcome !== 'cancelled') throw new QaPersistenceError('invalid_request', 'QA generation outcome is invalid');
    const summary = ensureString(summaryInput, 'generation summary', 500);
    const failureJson = failure === undefined ? null : boundedJson(failure, 20_000, 'QA generation failure');
    const now = this.#nowIso();
    this.#database.transaction(() => {
      const row = this.#findRun(project, runId);
      if (row.generation_status === outcome && row.execution_status === 'not_started') return;
      if (row.execution_status !== 'not_started' || row.generation_status === 'awaiting_review' || row.generation_status === 'approved_for_execution' || TERMINAL_GENERATION.has(row.generation_status)) {
        throw new QaPersistenceError('invalid_state', 'QA generation is not active for this worker');
      }
      if (row.active_job_owner !== owner) throw new QaPersistenceError('active_owner_conflict', 'QA generation is not owned by this worker');
      this.#database.prepare(
        'UPDATE qa_runs SET generation_status=?,host_generation_pending=0,summary=?,failure_json=?,cancel_requested=CASE WHEN ? THEN 1 ELSE cancel_requested END,active_job_owner=NULL,owner_lease_expires_at=NULL,finished_at=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND active_job_owner=?',
      ).run(outcome, summary, failureJson, outcome === 'cancelled' ? 1 : 0, now, now, project.project_id, project.environment_id, runId, owner);
    }).immediate();
  }

  cancelGeneration(projectInput: unknown, runId: string, summaryInput = 'QA run cancelled.', failure?: unknown): boolean {
    const project = this.#assertProject(projectInput);
    const summary = ensureString(summaryInput, 'generation summary', 500);
    const failureJson = failure === undefined ? null : boundedJson(failure, 20_000, 'QA generation failure');
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const row = this.#findRun(project, runId);
      if (row.generation_status === 'cancelled' && row.execution_status === 'not_started') return false;
      if (row.execution_status !== 'not_started' || TERMINAL_GENERATION.has(row.generation_status)) {
        throw new QaPersistenceError('invalid_state', 'QA run cannot be cancelled in its current state');
      }
      const changed = this.#database.prepare(
        'UPDATE qa_runs SET generation_status=\'cancelled\',host_generation_pending=0,summary=?,failure_json=?,cancel_requested=1,approved_decision_id=NULL,approved_scenario_ids_json=\'[]\',active_job_owner=NULL,owner_lease_expires_at=NULL,finished_at=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND execution_status=\'not_started\'',
      ).run(summary, failureJson, now, now, project.project_id, project.environment_id, runId).changes;
      return changed === 1;
    }).immediate();
  }

  writeStageResult(input: QaStageWrite): QaStageResult {
    const project = this.#assertProject(input.project);
    return this.#database.transaction(() => this.#writeStageResult(project, input)).immediate();
  }

  #writeStageResult(project: QaProjectIdentity, input: QaStageWrite): QaStageResult {
    const owner = stableOwner(input.owner_id);
    if (!/^[a-z][a-z0-9._:-]{0,63}$/.test(input.stage)) throw new QaPersistenceError('invalid_request', 'QA stage name is invalid');
    const dependencies = normalizeDependencies(input.dependencies);
    const stageInputJson = boundedJson({
      contract_version: 1,
      stage: input.stage,
      input: input.input,
      dependencies,
    }, MAX_STAGE_INPUT_BYTES, 'QA stage input');
    const inputHash = hashText(stageInputJson);
    let payload = input.payload;
    if (input.stage === 'context_pack') {
      const batchResult = ContextPackBuildResultSchema.safeParse(input.payload);
      if (batchResult.success) {
        if (batchResult.data.batches.some(batch => !compareProject(batch.context.project, project))) throw new QaPersistenceError('environment_mismatch', 'A QA context batch belongs to a different project or environment');
        payload = batchResult.data;
      } else {
        try {
          payload = ContextPackSchema.parse(input.payload) as ContextPack;
        } catch {
          throw new QaPersistenceError('invalid_request', 'QA context pack does not match contract v1');
        }
        if (!compareProject((payload as ContextPack).project, project)) throw new QaPersistenceError('environment_mismatch', 'QA context pack belongs to a different project or environment');
      }
    }
    const payloadJson = boundedJson(payload, MAX_STAGE_RESULT_BYTES, 'QA stage result');
    const payloadHash = hashText(payloadJson);
    const tokenUsage = parseTokenUsage(input.token_usage);
    const tokenUsageJson = canonicalJson(tokenUsage);
    const now = this.#nowIso();
    const run = this.#findRun(project, input.run_id);
    if (run.active_job_owner !== owner || !run.owner_lease_expires_at || run.owner_lease_expires_at <= now ||
      (run.generation_status !== 'generating' && run.generation_status !== 'revising') || run.execution_status !== 'not_started') {
      throw new QaPersistenceError('active_owner_conflict', 'QA stage write is not owned by an active generation worker');
    }
    if (run.cancel_requested) throw new QaPersistenceError('cancelled', 'QA run cancellation was requested');
    this.#invalidateRunStageLinks(project, run.run_id, input.stage, dependencies);
    for (const dependency of dependencies) this.#insertRunSource(project, run.run_id, dependency.source_ref, dependency.content_hash, now);
    const existing = this.#database.prepare(
      'SELECT payload_hash,payload_json,token_usage_json FROM qa_stage_results WHERE project_id=? AND environment_id=? AND stage=? AND input_hash=?',
    ).get(project.project_id, project.environment_id, input.stage, inputHash) as { payload_hash: string; payload_json: string; token_usage_json: string } | undefined;
    let reused = Boolean(existing);
    let storedPayload = payload;
    let storedPayloadJson = payloadJson;
    let storedPayloadHash = payloadHash;
    let storedTokenUsage = tokenUsage;
    if (existing) {
      const sameContext = input.stage === 'context_pack' && this.#sameContextContent(existing.payload_json, payloadJson);
      if (existing.payload_hash !== payloadHash && !sameContext) {
        throw new QaPersistenceError('conflict', 'QA stage input already has a different committed result');
      }
      storedPayloadJson = existing.payload_json;
      storedPayloadHash = existing.payload_hash;
      storedPayload = parseJson(existing.payload_json, 'QA stage result');
      storedTokenUsage = parseTokenUsage(parseJson(existing.token_usage_json, 'QA stage token usage'));
      this.#database.prepare(
        'UPDATE qa_stage_results SET last_used_at=? WHERE project_id=? AND environment_id=? AND stage=? AND input_hash=?',
      ).run(now, project.project_id, project.environment_id, input.stage, inputHash);
    } else {
      this.#database.prepare(
        'INSERT INTO qa_stage_results(project_id,environment_id,stage,input_hash,payload_hash,payload_json,token_usage_json,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(project.project_id, project.environment_id, input.stage, inputHash, payloadHash, payloadJson, tokenUsageJson, now, now);
      for (const dependency of dependencies) {
        this.#database.prepare(
          'INSERT INTO qa_stage_dependencies(project_id,environment_id,stage,input_hash,source_type,source_id,revision,content_hash) VALUES(?,?,?,?,?,?,?,?)',
        ).run(project.project_id, project.environment_id, input.stage, inputHash, dependency.source_ref.source_type, dependency.source_ref.source_id, dependency.source_ref.revision, dependency.content_hash);
      }
    }
    this.#database.prepare(
      'INSERT INTO qa_run_stages(project_id,environment_id,run_id,stage,input_hash,status,committed_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_id,environment_id,run_id,stage) DO UPDATE SET input_hash=excluded.input_hash,status=\'current\',committed_at=excluded.committed_at',
    ).run(project.project_id, project.environment_id, run.run_id, input.stage, inputHash, 'current', now);
    this.#refreshRunTokenUsage(project, run.run_id);
    this.#database.prepare(
      'UPDATE qa_runs SET updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
    ).run(now, project.project_id, project.environment_id, run.run_id);
    return { payload: storedPayload, input_hash: inputHash, payload_hash: storedPayloadHash, reused, token_usage: storedTokenUsage };
  }

  #sameContextContent(leftJson: string, rightJson: string): boolean {
    try {
      const left = ContextPackSchema.parse(JSON.parse(leftJson)) as ContextPack;
      const right = ContextPackSchema.parse(JSON.parse(rightJson)) as ContextPack;
      return canonicalJson({ ...left, created_at: '' }) === canonicalJson({ ...right, created_at: '' });
    } catch {
      try {
        const left = ContextPackBuildResultSchema.parse(JSON.parse(leftJson)) as ContextPackBuildResult;
        const right = ContextPackBuildResultSchema.parse(JSON.parse(rightJson)) as ContextPackBuildResult;
        const normalize = (value: ContextPackBuildResult) => ({
          ...value,
          batches: value.batches.map(batch => ({ ...batch, context: { ...batch.context, created_at: '' } })),
        });
        return canonicalJson(normalize(left)) === canonicalJson(normalize(right));
      } catch {
        return false;
      }
    }
  }

  #invalidateRunStageLinks(project: QaProjectIdentity, runId: string, newStage: string, dependencies: readonly { source_ref: SourceRef; content_hash: string }[]): void {
    if (!dependencies.length) return;
    const links = this.#database.prepare(
      'SELECT stage,input_hash FROM qa_run_stages WHERE project_id=? AND environment_id=? AND run_id=? AND status=\'current\'',
    ).all(project.project_id, project.environment_id, runId) as Array<{ stage: string; input_hash: string }>;
    const newBySource = new Map(dependencies.map(item => [item.source_ref.source_type + '\\0' + item.source_ref.source_id, item]));
    for (const link of links) {
      if (link.stage === newStage) continue;
      const oldDependencies = this.#database.prepare(
        'SELECT source_type,source_id,revision,content_hash FROM qa_stage_dependencies WHERE project_id=? AND environment_id=? AND stage=? AND input_hash=?',
      ).all(project.project_id, project.environment_id, link.stage, link.input_hash) as Array<{ source_type: string; source_id: string; revision: string; content_hash: string }>;
      const changed = oldDependencies.some(old => {
        const current = newBySource.get(old.source_type + '\\0' + old.source_id);
        return current && (current.source_ref.revision !== old.revision || current.content_hash !== old.content_hash);
      });
      if (changed) {
        this.#database.prepare(
          'UPDATE qa_run_stages SET status=\'invalidated\' WHERE project_id=? AND environment_id=? AND run_id=? AND stage=?',
        ).run(project.project_id, project.environment_id, runId, link.stage);
      }
    }
  }

  #insertRunSource(project: QaProjectIdentity, runId: string, sourceRef: SourceRef, contentHash: string, now: string): void {
    const sourceJson = canonicalJson(sourceRef);
    this.#database.prepare(
      'INSERT OR IGNORE INTO qa_run_sources(project_id,environment_id,run_id,source_type,source_id,revision,content_hash,source_ref_json,recorded_at) VALUES(?,?,?,?,?,?,?,?,?)',
    ).run(project.project_id, project.environment_id, runId, sourceRef.source_type, sourceRef.source_id, sourceRef.revision, contentHash, sourceJson, now);
  }

  saveContextPack(projectInput: unknown, runId: string, ownerId: string, packInput: unknown, tokenUsage?: QaTokenUsage): QaStageResult {
    const project = this.#assertProject(projectInput);
    let pack: ContextPack;
    try {
      pack = ContextPackSchema.parse(packInput) as ContextPack;
    } catch {
      throw new QaPersistenceError('invalid_request', 'QA context pack does not match contract v1');
    }
    if (!compareProject(pack.project, project)) throw new QaPersistenceError('environment_mismatch', 'QA context pack belongs to a different project or environment');
    const dependencyHashes = new Map<string, { source_ref: SourceRef; values: string[] }>();
    const addHash = (sourceRef: SourceRef, value: unknown) => {
      const key = sourceRef.source_type + '\\0' + sourceRef.source_id;
      const row = dependencyHashes.get(key) ?? { source_ref: sourceRef, values: [] };
      if (row.source_ref.revision !== sourceRef.revision) throw new QaPersistenceError('invalid_request', 'A context pack contains conflicting revisions for one source ID');
      row.values.push(hashValue(value));
      dependencyHashes.set(key, row);
    };
    for (const requirement of pack.requirements) {
      for (const sourceRef of requirement.source_refs) addHash(sourceRef, requirement);
    }
    for (const evidence of pack.evidence) addHash(evidence.source_ref, { content: evidence.content, confidence: evidence.confidence });
    for (const sourceRef of pack.source_refs) {
      const key = sourceRef.source_type + '\\0' + sourceRef.source_id;
      if (!dependencyHashes.has(key)) addHash(sourceRef, sourceRef);
    }
    const dependencies = Array.from(dependencyHashes.values()).map(value => ({
      source_ref: value.source_ref,
      content_hash: hashText(value.values.sort().join(':')),
    }));
    const cacheInput = {
      project: pack.project,
      requirements: pack.requirements,
      evidence: pack.evidence,
      source_refs: pack.source_refs,
      confidence: pack.confidence,
      provenance: pack.provenance,
    };
    return this.#database.transaction(() => {
      const result = this.#writeStageResult(project, {
        run_id: runId, project, owner_id: ownerId, stage: 'context_pack', input: cacheInput,
        dependencies, payload: pack, token_usage: tokenUsage,
      });
      const storedPack = ContextPackSchema.parse(result.payload) as ContextPack;
      const now = this.#nowIso();
      for (const evidence of storedPack.evidence) {
        const evidenceJson = canonicalJson(evidence);
        const evidenceHash = hashValue({ content: evidence.content, confidence: evidence.confidence });
        this.#database.prepare(
          'INSERT OR IGNORE INTO qa_evidence(project_id,environment_id,run_id,evidence_id,content_hash,source_ref_json,evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
        ).run(project.project_id, project.environment_id, runId, evidence.evidence_id, evidenceHash, canonicalJson(evidence.source_ref), evidenceJson, now);
      }
      return result;
    }).immediate();
  }

  saveContextPackBuild(projectInput: unknown, runId: string, ownerId: string, buildInput: unknown, tokenUsage?: QaTokenUsage): QaStageResult {
    const project = this.#assertProject(projectInput);
    let build: ContextPackBuildResult;
    try {
      build = ContextPackBuildResultSchema.parse(buildInput) as ContextPackBuildResult;
    } catch {
      throw new QaPersistenceError('invalid_request', 'QA context batch result is invalid');
    }
    if (build.batches.some(batch => !compareProject(batch.context.project, project))) throw new QaPersistenceError('environment_mismatch', 'A QA context batch belongs to a different project or environment');
    const dependencyHashes = new Map<string, { source_ref: SourceRef; values: string[] }>();
    const evidenceById = new Map<string, ContextPack['evidence'][number]>();
    for (const batch of build.batches) {
      const pack = batch.context;
      const addHash = (sourceRef: SourceRef, value: unknown) => {
        const key = sourceRef.source_type + '\\0' + sourceRef.source_id;
        const row = dependencyHashes.get(key) ?? { source_ref: sourceRef, values: [] };
        if (row.source_ref.revision !== sourceRef.revision) throw new QaPersistenceError('invalid_request', 'QA context batches contain conflicting revisions for one source ID');
        row.values.push(hashValue(value));
        dependencyHashes.set(key, row);
      };
      for (const requirement of pack.requirements) for (const sourceRef of requirement.source_refs) addHash(sourceRef, requirement);
      for (const evidence of pack.evidence) {
        addHash(evidence.source_ref, { content: evidence.content, confidence: evidence.confidence });
        const prior = evidenceById.get(evidence.evidence_id);
        if (prior && canonicalJson(prior) !== canonicalJson(evidence)) throw new QaPersistenceError('conflict', 'Context batches contain conflicting evidence with the same ID');
        evidenceById.set(evidence.evidence_id, evidence);
      }
      for (const sourceRef of pack.source_refs) {
        const key = sourceRef.source_type + '\\0' + sourceRef.source_id;
        if (!dependencyHashes.has(key)) addHash(sourceRef, sourceRef);
      }
    }
    const dependencies = Array.from(dependencyHashes.values()).map(value => ({
      source_ref: value.source_ref,
      content_hash: hashText(value.values.sort().join(':')),
    }));
    const cacheInput = {
      status: build.status,
      ...(build.context_refresh_id ? { context_refresh_id: build.context_refresh_id } : {}),
      batches: build.batches.map(batch => ({ ...batch, context: { ...batch.context, created_at: '' } })),
      blocked_mandatory_items: build.blocked_mandatory_items,
      omitted_optional_items: build.omitted_optional_items,
      truncated_optional_items: build.truncated_optional_items,
      merged_evidence_references: build.merged_evidence_references,
      budget: build.budget,
    };
    return this.#database.transaction(() => {
      const result = this.#writeStageResult(project, {
        run_id: runId, project, owner_id: ownerId, stage: 'context_pack', input: cacheInput,
        dependencies, payload: build, token_usage: tokenUsage,
      });
      const stored = ContextPackBuildResultSchema.parse(result.payload) as ContextPackBuildResult;
      const now = this.#nowIso();
      const items = new Map(stored.batches.flatMap(batch => batch.context.evidence).map(evidence => [evidence.evidence_id, evidence]));
      for (const evidence of items.values()) {
        const evidenceJson = canonicalJson(evidence);
        const evidenceHash = hashValue({ content: evidence.content, confidence: evidence.confidence });
        this.#database.prepare(
          'INSERT OR IGNORE INTO qa_evidence(project_id,environment_id,run_id,evidence_id,content_hash,source_ref_json,evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
        ).run(project.project_id, project.environment_id, runId, evidence.evidence_id, evidenceHash, canonicalJson(evidence.source_ref), evidenceJson, now);
      }
      return result;
    }).immediate();
  }

  readStageResult(projectInput: unknown, runId: string, stageInput: string): QaStageResult | null {
    const project = this.#assertProject(projectInput);
    const stage = ensureString(stageInput, 'stage name', 64);
    const link = this.#database.prepare(
      'SELECT input_hash,status FROM qa_run_stages WHERE project_id=? AND environment_id=? AND run_id=? AND stage=?',
    ).get(project.project_id, project.environment_id, runId, stage) as { input_hash: string; status: string } | undefined;
    if (!link || link.status !== 'current') return null;
    const result = this.#database.prepare(
      'SELECT payload_hash,payload_json,token_usage_json FROM qa_stage_results WHERE project_id=? AND environment_id=? AND stage=? AND input_hash=? AND stale=0',
    ).get(project.project_id, project.environment_id, stage, link.input_hash) as { payload_hash: string; payload_json: string; token_usage_json: string } | undefined;
    if (!result) return null;
    const now = this.#nowIso();
    this.#database.prepare(
      'UPDATE qa_stage_results SET last_used_at=? WHERE project_id=? AND environment_id=? AND stage=? AND input_hash=?',
    ).run(now, project.project_id, project.environment_id, stage, link.input_hash);
    return { payload: parseJson(result.payload_json, 'QA stage result'), input_hash: link.input_hash, payload_hash: result.payload_hash, reused: true, token_usage: parseTokenUsage(parseJson(result.token_usage_json, 'QA token usage')) };
  }

  #refreshRunTokenUsage(project: QaProjectIdentity, runId: string): void {
    const rows = this.#database.prepare(
      'SELECT s.token_usage_json FROM qa_run_stages r JOIN qa_stage_results s ON s.project_id=r.project_id AND s.environment_id=r.environment_id AND s.stage=r.stage AND s.input_hash=r.input_hash WHERE r.project_id=? AND r.environment_id=? AND r.run_id=? AND r.status=\'current\'',
    ).all(project.project_id, project.environment_id, runId) as Array<{ token_usage_json: string }>;
    const totals: Record<string, number> = {};
    for (const row of rows) {
      for (const [key, value] of Object.entries(parseTokenUsage(parseJson(row.token_usage_json, 'QA token usage')))) totals[key] = (totals[key] ?? 0) + value;
    }
    this.#database.prepare(
      'UPDATE qa_runs SET token_usage_json=? WHERE project_id=? AND environment_id=? AND run_id=?',
    ).run(canonicalJson(totals), project.project_id, project.environment_id, runId);
  }

  saveScenarioSet(input: QaScenarioSetWrite): QaScenarioSetResult {
    const project = this.#assertProject(input.project);
    const owner = stableOwner(input.owner_id);
    ensureString(input.scenario_set_revision, 'scenario set revision', 256);
    if (!Array.isArray(input.scenarios) || input.scenarios.length > 100) throw new QaPersistenceError('capacity_exceeded', 'Scenario set exceeds the contract limit');
    let scenarios: Scenario[];
    let coverage: CoverageReport;
    try {
      scenarios = input.scenarios.map(scenario => ScenarioSchema.parse(scenario) as Scenario);
      coverage = CoverageReportSchema.parse(input.coverage) as CoverageReport;
    } catch {
      throw new QaPersistenceError('invalid_request', 'QA scenarios or coverage do not match contract v1');
    }
    const scenarioIds = new Set<string>();
    for (const scenario of scenarios) {
      if (!compareProject(scenario.project, project)) throw new QaPersistenceError('environment_mismatch', 'QA scenario belongs to a different project or environment');
      if (scenarioIds.has(scenario.scenario_id)) throw new QaPersistenceError('invalid_scenario', 'QA scenario IDs must be unique in a scenario set');
      scenarioIds.add(scenario.scenario_id);
    }
    if (scenarios.length < 1) throw new QaPersistenceError('invalid_scenario', 'A reviewable QA scenario set must contain at least one scenario');
    const manifest = { scenario_set_revision: input.scenario_set_revision, scenarios, coverage };
    const manifestJson = boundedJson(manifest, MAX_STAGE_RESULT_BYTES, 'QA scenario set');
    const manifestHash = hashText(manifestJson);
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const run = this.#findRun(project, input.run_id);
      const hostWrite = owner === 'qa-host' && run.host_generation_pending === 1;
      if ((!hostWrite && run.active_job_owner !== owner) || run.execution_status !== 'not_started' ||
        !['generating', 'revising', 'awaiting_review', 'approved_for_execution'].includes(run.generation_status)) {
        throw new QaPersistenceError('active_owner_conflict', 'QA scenario revision is not owned by the active generation worker or host handoff');
      }
      const existingSet = this.#database.prepare(
        'SELECT manifest_hash FROM qa_scenario_sets WHERE project_id=? AND environment_id=? AND run_id=? AND scenario_set_revision=?',
      ).get(project.project_id, project.environment_id, input.run_id, input.scenario_set_revision) as { manifest_hash: string } | undefined;
      if (existingSet) {
        if (existingSet.manifest_hash !== manifestHash) throw new QaPersistenceError('conflict', 'Scenario set revision is immutable');
        this.#database.prepare(
          'UPDATE qa_runs SET generation_status=CASE WHEN generation_status IN (\'revising\',\'generating\') THEN \'awaiting_review\' ELSE generation_status END,host_generation_pending=0,active_job_owner=NULL,owner_lease_expires_at=NULL,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
        ).run(now, project.project_id, project.environment_id, input.run_id);
        return { created: false, manifest_hash: manifestHash, scenario_set_revision: input.scenario_set_revision };
      }
      for (const scenario of scenarios) {
        const existingScenario = this.#database.prepare(
          'SELECT content_hash,scenario_json FROM qa_scenarios WHERE project_id=? AND environment_id=? AND run_id=? AND scenario_id=? AND revision=?',
        ).get(project.project_id, project.environment_id, input.run_id, scenario.scenario_id, scenario.revision) as { content_hash: string; scenario_json: string } | undefined;
        const scenarioJson = canonicalJson(scenario);
        if (existingScenario) {
          if (existingScenario.content_hash !== scenario.content_hash.toLowerCase() || existingScenario.scenario_json !== scenarioJson) {
            throw new QaPersistenceError('conflict', 'Scenario revision is immutable');
          }
        } else {
          const latest = this.#database.prepare(
            'SELECT max(revision) revision FROM qa_scenarios WHERE project_id=? AND environment_id=? AND run_id=? AND scenario_id=?',
          ).get(project.project_id, project.environment_id, input.run_id, scenario.scenario_id) as { revision: number | null };
          if (latest.revision !== null && scenario.revision <= latest.revision) throw new QaPersistenceError('stale_revision', 'Scenario revision must increase when its content changes');
          this.#database.prepare(
            'INSERT INTO qa_scenarios(project_id,environment_id,run_id,scenario_id,revision,content_hash,scenario_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
          ).run(project.project_id, project.environment_id, input.run_id, scenario.scenario_id, scenario.revision, scenario.content_hash.toLowerCase(), scenarioJson, now);
        }
      }
      this.#database.prepare(
        'INSERT INTO qa_scenario_sets(project_id,environment_id,run_id,scenario_set_revision,manifest_hash,manifest_json,coverage_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
      ).run(project.project_id, project.environment_id, input.run_id, input.scenario_set_revision, manifestHash, manifestJson, canonicalJson(coverage), now);
      this.#database.prepare(
        'UPDATE qa_runs SET generation_status=\'awaiting_review\',host_generation_pending=0,execution_status=\'not_started\',current_scenario_set_revision=?,approved_decision_id=NULL,approved_scenario_ids_json=\'[]\',summary=?,coverage_json=?,failure_json=NULL,active_job_owner=NULL,owner_lease_expires_at=NULL,finished_at=NULL,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
      ).run(input.scenario_set_revision, input.summary ?? 'QA scenarios are ready for review.', canonicalJson(coverage), now, project.project_id, project.environment_id, input.run_id);
      if (input.token_usage && Object.keys(input.token_usage).length) {
        const stored = parseTokenUsage(parseJson(this.#findRun(project, input.run_id).token_usage_json, 'QA token usage'));
        const totals = { ...stored };
        for (const [key, value] of Object.entries(input.token_usage)) totals[`host_${key}`] = (totals[`host_${key}`] ?? 0) + value;
        this.#database.prepare('UPDATE qa_runs SET token_usage_json=? WHERE project_id=? AND environment_id=? AND run_id=?')
          .run(canonicalJson(totals), project.project_id, project.environment_id, input.run_id);
      }
      return { created: true, manifest_hash: manifestHash, scenario_set_revision: input.scenario_set_revision };
    }).immediate();
  }

  recordDecision(projectInput: unknown, runId: string, decisionInput: unknown, options: { await_host_generation?: boolean } = {}): QaDecisionResult {
    const project = this.#assertProject(projectInput);
    let decision: Decision;
    try {
      decision = DecisionSchema.parse(decisionInput) as Decision;
    } catch {
      throw new QaPersistenceError('invalid_request', 'QA review decision does not match contract v1');
    }
    if (!compareProject(decision.project, project)) throw new QaPersistenceError('environment_mismatch', 'QA review decision belongs to a different project or environment');
    if (decision.generation_run_id !== runId) throw new QaPersistenceError('stale_revision', 'QA review decision references another generation run');
    const hash = hashValue(decision);
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const run = this.#findRun(project, runId);
      const current = this.#readCurrentScenarioSet(project, run);
      try {
        validateReviewDecision(decision, {
          project, generation_run_id: runId,
          scenario_set_revision: current.revision,
          scenarios: current.scenarios,
        });
      } catch (error) {
        const code = (error as { code?: string }).code;
        throw new QaPersistenceError(code === 'environment_mismatch' ? 'environment_mismatch' : code === 'invalid_scenario' ? 'invalid_scenario' : 'stale_revision', 'QA review decision is stale or does not match the current scenario set');
      }
      const duplicate = this.#database.prepare(
        'SELECT decision_hash,decision_json FROM qa_decisions WHERE project_id=? AND environment_id=? AND run_id=? AND idempotency_key=?',
      ).get(project.project_id, project.environment_id, runId, decision.idempotency_key) as { decision_hash: string; decision_json: string } | undefined;
      if (duplicate) {
        if (duplicate.decision_hash !== hash) throw new QaPersistenceError('conflict', 'QA decision idempotency key was used with a different decision');
        return { created: false, decision: parseJson<Decision>(duplicate.decision_json, 'QA decision') };
      }
      if (run.generation_status !== 'awaiting_review' || run.execution_status !== 'not_started') {
        throw new QaPersistenceError('invalid_state', 'QA run is not accepting a new review decision');
      }
      this.#database.prepare(
        'INSERT INTO qa_decisions(project_id,environment_id,run_id,decision_id,idempotency_key,scenario_set_revision,decision_kind,decision_hash,decision_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).run(project.project_id, project.environment_id, runId, decision.decision_id, decision.idempotency_key, decision.scenario_set_revision, decision.decision, hash, canonicalJson(decision), now);
      if (decision.decision === 'approve_and_execute') {
        this.#database.prepare(
          'UPDATE qa_runs SET generation_status=\'approved_for_execution\',execution_status=\'not_started\',approved_decision_id=?,approved_scenario_ids_json=?,summary=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
        ).run(decision.decision_id, canonicalJson(decision.selected_scenario_ids), decision.rationale || 'QA scenarios were approved for execution.', now, project.project_id, project.environment_id, runId);
      } else if (decision.decision === 'request_changes') {
        this.#database.prepare(
          "UPDATE qa_runs SET generation_status=?,host_generation_pending=?,approved_decision_id=NULL,approved_scenario_ids_json='[]',summary=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?",
        ).run(options.await_host_generation ? 'generating' : 'revising', options.await_host_generation ? 1 : 0, decision.rationale || 'QA scenarios need revision.', now, project.project_id, project.environment_id, runId);
      } else {
        this.#database.prepare(
          'UPDATE qa_runs SET generation_status=\'rejected\',approved_decision_id=NULL,approved_scenario_ids_json=\'[]\',summary=?,finished_at=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
        ).run(decision.rationale || 'QA scenarios were rejected.', now, now, project.project_id, project.environment_id, runId);
      }
      return { created: true, decision };
    }).immediate();
  }

  getLatestDecision(projectInput: unknown, runId: string): Decision | null {
    const project = this.#assertProject(projectInput);
    this.#findRun(project, runId);
    const row = this.#database.prepare(
      'SELECT decision_json FROM qa_decisions WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY created_at DESC,decision_id DESC LIMIT 1',
    ).get(project.project_id, project.environment_id, runId) as { decision_json: string } | undefined;
    return row ? (DecisionSchema.parse(parseJson(row.decision_json, 'QA decision')) as Decision) : null;
  }

  getDecisionByIdempotencyKey(projectInput: unknown, runId: string, idempotencyKey: string): Decision | null {
    const project = this.#assertProject(projectInput);
    const key = ensureString(idempotencyKey, 'decision idempotency key', 256);
    this.#findRun(project, runId);
    const row = this.#database.prepare(
      'SELECT decision_json FROM qa_decisions WHERE project_id=? AND environment_id=? AND run_id=? AND idempotency_key=?',
    ).get(project.project_id, project.environment_id, runId, key) as { decision_json: string } | undefined;
    return row ? (DecisionSchema.parse(parseJson(row.decision_json, 'QA decision')) as Decision) : null;
  }

  recordValidatedReference(projectInput: unknown, runId: string, referenceInput: unknown): ExecutionReference {
    const project = this.#assertProject(projectInput);
    let reference: ExecutionReference;
    try {
      reference = ExecutionReferenceSchema.parse(referenceInput) as ExecutionReference;
    } catch {
      throw new QaPersistenceError('invalid_reference', 'Validated QA execution reference does not match contract v1');
    }
    if (!compareProject(reference.project, project)) throw new QaPersistenceError('environment_mismatch', 'Validated QA reference belongs to a different project or environment');
    const json = canonicalJson(reference);
    return this.#database.transaction(() => {
      this.#findRun(project, runId);
      const existing = this.#database.prepare(
        'SELECT reference_json FROM qa_validated_references WHERE project_id=? AND environment_id=? AND run_id=? AND kind=? AND reference_id=? AND revision=?',
      ).get(project.project_id, project.environment_id, runId, reference.kind, reference.reference_id, reference.revision) as { reference_json: string } | undefined;
      if (existing && existing.reference_json !== json) throw new QaPersistenceError('conflict', 'Validated QA reference is immutable');
      this.#database.prepare(
        'INSERT OR IGNORE INTO qa_validated_references(project_id,environment_id,run_id,kind,reference_id,revision,reference_json) VALUES(?,?,?,?,?,?,?)',
      ).run(project.project_id, project.environment_id, runId, reference.kind, reference.reference_id, reference.revision, json);
      return reference;
    }).immediate();
  }

  listValidatedReferences(projectInput: unknown, runId: string): ExecutionReference[] {
    const project = this.#assertProject(projectInput);
    this.#findRun(project, runId);
    const rows = this.#database.prepare(
      'SELECT reference_json FROM qa_validated_references WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY kind,reference_id,revision',
    ).all(project.project_id, project.environment_id, runId) as Array<{ reference_json: string }>;
    return rows.map(row => ExecutionReferenceSchema.parse(parseJson(row.reference_json, 'validated reference')) as ExecutionReference);
  }

  /** Issue a short-lived permit for one exact upcoming Forge attempt. Only Studio calls this. */
  approveForgeExecution(projectInput: unknown, runId: string, revision: string, targetHash: string, scope: string): void {
    const project = this.#assertProject(projectInput);
    const now = this.#nowIso();
    this.#database.transaction(() => {
      const { run, latest_decision: decision, execution_attempts } = this.getReportSnapshot(project, runId);
      const last = execution_attempts.at(-1);
      if (!run.request.forge_connector_id || !decision || decision.decision !== 'approve_and_execute' ||
          decision.scenario_set_revision !== revision || run.scenario_set_revision !== revision || run.cancel_requested) {
        throw new QaPersistenceError('stale_revision', 'Approve the current Forge scenario selection before authorizing a browser run.');
      }
      if (!forgeExecutionCanRequest(run.lifecycle.execution_status, last?.status)) {
        throw new QaPersistenceError('invalid_state', 'An attempt is active, complete, or needs reconciliation. Refresh the run before approving.');
      }
      const attempt_number = (last?.attempt_number ?? 0) + 1;
      if (forgeExecutionScope(project, runId, decision, targetHash, attempt_number) !== scope) {
        throw new QaPersistenceError('stale_revision', 'The execution scope changed. Review the target and approved scenarios again.');
      }
      const approval = { scope, target_hash: targetHash, attempt_number, approved_at: now, expires_at: new Date(Date.parse(now) + 15 * 60_000).toISOString() };
      this.#database.prepare('UPDATE qa_runs SET progress_json=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?')
        .run(boundedJson({ ...run.progress, forge_execution_approval: approval }, 50_000, 'QA progress'), now, project.project_id, project.environment_id, runId);
    }).immediate();
  }

  claimExecution(projectInput: unknown, runId: string, manifestInput: unknown, ownerInput: string, forgeTargetHash?: string): QaExecutionClaim {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    let manifest: ExecutionHandoffManifest;
    try {
      manifest = ExecutionHandoffManifestSchema.parse(manifestInput) as ExecutionHandoffManifest;
    } catch {
      throw new QaPersistenceError('invalid_request', 'QA execution handoff does not match contract v1');
    }
    if (manifest.run_id !== runId || !compareProject(manifest.project, project) || !compareProject(manifest.target, project)) {
      throw new QaPersistenceError('environment_mismatch', 'QA execution handoff belongs to a different run, project, or environment');
    }
    const manifestJson = canonicalJson(manifest);
    const manifestHash = hashText(manifestJson);
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const run = this.#findRun(project, runId);
      const current = this.#readCurrentScenarioSet(project, run);
      const decisionRow = run.approved_decision_id ? this.#database.prepare(
        'SELECT decision_hash,decision_json FROM qa_decisions WHERE project_id=? AND environment_id=? AND run_id=? AND decision_id=?',
      ).get(project.project_id, project.environment_id, runId, run.approved_decision_id) as { decision_hash: string; decision_json: string } | undefined : undefined;
      const approvedScenarioIds = parseJson<string[]>(run.approved_scenario_ids_json, 'approved scenario IDs');
      if (!decisionRow || hashValue(manifest.decision) !== decisionRow.decision_hash ||
        canonicalJson(manifest.decision) !== decisionRow.decision_json ||
        canonicalJson(approvedScenarioIds) !== canonicalJson(manifest.decision.selected_scenario_ids) ||
        run.generation_status !== 'approved_for_execution' || run.current_scenario_set_revision !== manifest.scenario_set_revision) {
        throw new QaPersistenceError('stale_revision', 'QA execution handoff does not match the current approved scenario revision');
      }
      const knownReferences = this.#database.prepare(
        'SELECT reference_json FROM qa_validated_references WHERE project_id=? AND environment_id=? AND run_id=?',
      ).all(project.project_id, project.environment_id, runId) as Array<{ reference_json: string }>;
      try {
        validateExecutionHandoff(manifest, {
          project,
          generation_run_id: runId,
          scenario_set_revision: current.revision,
          scenarios: current.scenarios,
          known_references: knownReferences.map(item => ExecutionReferenceSchema.parse(parseJson(item.reference_json, 'validated reference')) as ExecutionReference),
        });
      } catch (error) {
        const code = (error as { code?: string }).code;
        throw new QaPersistenceError(code === 'invalid_reference' ? 'invalid_reference' : code === 'environment_mismatch' ? 'environment_mismatch' : 'stale_revision', 'QA execution handoff is stale or contains an unvalidated reference');
      }
      const existing = this.#database.prepare(
        'SELECT attempt_id,attempt_number,status,manifest_hash,manifest_json,started_at,owner_id FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? AND idempotency_key=?',
      ).get(project.project_id, project.environment_id, runId, manifest.idempotency_key) as { attempt_id: string; attempt_number: number; status: string; manifest_hash: string; manifest_json: string; started_at: string; owner_id: string } | undefined;
      const forge = Boolean(QaRunRequestSchema.parse(parseJson(run.request_json, 'QA run request')).forge_connector_id);
      if (existing) {
        if (forge && (existing.owner_id !== owner || !forgeTargetHash)) {
          throw new QaPersistenceError('unauthorized', 'This Forge attempt belongs to its original MCP session and configured environment.');
        }
        if (existing.manifest_hash !== manifestHash) throw new QaPersistenceError('conflict', 'Execution start idempotency key was used with a different handoff');
        if (existing.status === 'interrupted') throw new QaPersistenceError('execution_reconciliation_required', 'Interrupted QA execution must be reconciled before retrying');
        return { attempt_id: existing.attempt_id, attempt_number: existing.attempt_number, created: false, started_at: existing.started_at, manifest };
      }
      const prior = this.#database.prepare(
        'SELECT status FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY attempt_number DESC LIMIT 1',
      ).get(project.project_id, project.environment_id, runId) as { status: string } | undefined;
      if (prior && ['claimed', 'interrupted'].includes(prior.status)) {
        throw new QaPersistenceError(prior.status === 'interrupted' ? 'execution_reconciliation_required' : 'active_owner_conflict', prior.status === 'interrupted' ? 'Interrupted QA execution must be reconciled before retrying' : 'Another QA execution attempt is active');
      }
      const canRetryFinishedAttempt = Boolean(prior
        && prior.status === run.execution_status
        && (run.execution_status === 'partial' || run.execution_status === 'blocked' || run.execution_status === 'cancelled'));
      if (run.execution_status !== 'not_started' && !canRetryFinishedAttempt) throw new QaPersistenceError('invalid_state', 'QA execution is not available for a new attempt');
      const attemptNumber = ((this.#database.prepare(
        'SELECT max(attempt_number) attempt_number FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=?',
      ).get(project.project_id, project.environment_id, runId) as { attempt_number: number | null }).attempt_number ?? 0) + 1;
      if (forge) {
        const progress = parseJson<Record<string, unknown>>(run.progress_json, 'QA progress');
        if (run.cancel_requested || !forgeTargetHash || !hasForgeExecutionApproval(progress,
          forgeExecutionScope(project, runId, manifest.decision, forgeTargetHash, attemptNumber), forgeTargetHash, attemptNumber, now)) {
          throw new QaPersistenceError('unauthorized', 'Approve browser execution for this exact Forge run in Studio → QA runs → Run.');
        }
      }
      const attemptId = this.#newId();
      this.#database.prepare(
        'INSERT INTO qa_execution_attempts(project_id,environment_id,run_id,attempt_id,attempt_number,idempotency_key,manifest_hash,manifest_json,owner_id,status,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ).run(project.project_id, project.environment_id, runId, attemptId, attemptNumber, manifest.idempotency_key, manifestHash, manifestJson, owner, 'claimed', now);
      const claimSummary = attemptNumber > 1 ? 'Re-claimed (attempt ' + attemptNumber + ').' : 'Approved QA execution was claimed.';
      this.#database.prepare(
        'UPDATE qa_runs SET execution_status=\'executing\',summary=?,failure_json=NULL,cancel_requested=0,finished_at=NULL,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
      ).run(claimSummary, now, project.project_id, project.environment_id, runId);
      return { attempt_id: attemptId, attempt_number: attemptNumber, created: true, started_at: now, manifest };
    }).immediate();
  }

  /** Recover an outcome without opening a browser or starting a new attempt. */
  recoverExecutionPass(projectInput: unknown, input: QaPassRecoveryInput, authorizationId?: string) {
    const project = this.#assertProject(projectInput);
    const { run_id: runId, execution_id: attemptId, scenario_id: scenarioId } = input;
    return this.#database.transaction(() => {
      const run = this.getRun(project, runId);
      const scope = [project.project_id, project.environment_id, runId] as const;
      const attempt = this.#database.prepare(
        'SELECT attempt_id,owner_id,status,manifest_json,started_at,finished_at FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? ORDER BY attempt_number DESC LIMIT 1',
      ).get(...scope) as {attempt_id:string;owner_id:string;status:string;manifest_json:string;started_at:string;finished_at:string|null}|undefined;
      if (!attempt || attempt.attempt_id !== attemptId || !attempt.finished_at || !['partial','blocked','completed'].includes(attempt.status)
        || run.lifecycle.execution_status !== attempt.status) {
        throw new QaPersistenceError('invalid_state', 'Only the latest finished QA attempt can recover a saved PASS.');
      }
      const manifest = ExecutionHandoffManifestSchema.parse(JSON.parse(attempt.manifest_json));
      const decision = this.getLatestDecision(project, runId);
      const reviewed = manifest.selected_scenario_revisions.find(item => item.scenario_id === scenarioId);
      const current = run.scenarios.find(item => item.scenario_id === scenarioId);
      if (decision?.decision !== 'approve_and_execute' || decision.decision_id !== manifest.decision.decision_id
        || run.scenario_set_revision !== manifest.scenario_set_revision || !reviewed || !current
        || reviewed.revision !== current.revision || reviewed.content_hash !== current.content_hash) {
        throw new QaPersistenceError('invalid_scenario', 'Recovery requires the original scenario to still be approved and unchanged.');
      }
      const row = this.#database.prepare(
        'SELECT result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND scenario_id=?',
      ).get(...scope,attemptId,scenarioId) as {result_json:string}|undefined;
      if (!row) throw new QaPersistenceError('invalid_state', 'No recorded blocked outcome was found for this scenario.');
      const prior = QaExecutionResultInputSchema.parse(JSON.parse(row.result_json));
      const auditKey = 'recover-pass:' + hashText(JSON.stringify([scenarioId,input.assertions]));
      const idempotent = Boolean(this.#database.prepare(
        'SELECT 1 FROM qa_execution_reconciliations WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND idempotency_key=?',
      ).get(...scope,attemptId,auditKey));
      if (idempotent && prior.outcome === 'passed') {
        return { run_id:runId,execution_id:attemptId,scenario_id:scenarioId,status:'already_recovered' as const,assertion_count:input.assertions.length };
      }
      if (!['partial','blocked'].includes(attempt.status) || !['blocked','not_run'].includes(prior.outcome)) {
        throw new QaPersistenceError('invalid_state', 'Recovery only replaces blocked or not-run outcomes, never a recorded verdict.');
      }
      const now = this.#nowIso();
      const alreadyUsed = new Set(this.#database.prepare(
        "SELECT result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND scenario_id<>? AND outcome='passed'",
      ).all(...scope,attemptId,scenarioId).flatMap(raw => {
        const result = QaExecutionResultInputSchema.parse(JSON.parse((raw as {result_json:string}).result_json));
        return (result.evidence_refs ?? []).filter(ref => ref.kind === 'evidence').map(ref => ref.reference_id);
      }));
      const uniqueIds = new Set<string>();
      const refs: ExecutionReference[] = [];
      for (const { assertion_run_id, evidence_id } of input.assertions) {
        if (uniqueIds.has(evidence_id) || alreadyUsed.has(evidence_id)) throw new QaPersistenceError('invalid_reference','Use distinct assertions not already used for another scenario.');
        uniqueIds.add(evidence_id);
        const evidence = this.#database.prepare(
          "SELECT r.created_at FROM runs r JOIN evidence e ON e.project_id=r.project_id AND e.run_id=r.id WHERE r.project_id=? AND r.memory_environment=? AND r.id=? AND r.session_id=? AND r.status='passed' AND e.id=? AND e.kind='assertion' AND e.outcome='passed'",
        ).get(project.project_id,project.environment_id,assertion_run_id,attempt.owner_id,evidence_id) as {created_at:string}|undefined;
        const created = Date.parse(evidence?.created_at ?? '');
        if (!evidence || !Number.isFinite(created) || created < Date.parse(attempt.started_at) || created > Date.parse(attempt.finished_at)) {
          throw new QaPersistenceError('invalid_reference','A saved passing assertion from the original session and attempt is required.');
        }
        for (const kind of ['run','assertion','evidence'] as const) refs.push({
          kind,reference_id:kind==='run'?assertion_run_id:evidence_id,project,
          revision:evidence.created_at+':'+evidence_id,validated_at:now,validated_by:'umb-mcp',
        });
      }
      const result = { run_id:runId,execution_id:attemptId,scenario_id:scenarioId,assertion_count:input.assertions.length };
      if (!authorizationId) return { ...result,status:'ready_for_confirmation' as const };
      const auditJson = boundedJson({ action:'recover_pass_from_saved_assertions', scenario_id:scenarioId, authorization_id:authorizationId, previous:prior, assertions:input.assertions },100_000,'QA recovery audit');
      for (const ref of refs) this.recordValidatedReference(project,runId,ref);
      const updated = { request_id:prior.request_id,scenario_id:scenarioId,outcome:'passed',evidence_refs:refs,reason:'Recovered from the original saved browser assertions with operator confirmation.' };
      const json = boundedJson(updated,500_000,'QA recovered result');
      this.#database.prepare(
        "UPDATE qa_execution_results SET outcome='passed',result_hash=?,result_json=? WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND scenario_id=?",
      ).run(hashText(json),json,...scope,attemptId,scenarioId);
      const terminalCount = (this.#database.prepare(
        "SELECT count(*) count FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND outcome IN ('passed','failed')",
      ).get(...scope,attemptId) as {count:number}).count;
      const status = terminalCount === manifest.decision.selected_scenario_ids.length ? 'completed' : 'partial';
      const summary = 'Recovered a recorded PASS from original browser evidence without replay.';
      this.#database.prepare(
        'INSERT INTO qa_execution_reconciliations(project_id,environment_id,run_id,attempt_id,reconciliation_id,idempotency_key,resolution,details_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(...scope,attemptId,this.#newId(),auditKey,status,auditJson,now);
      this.#database.prepare('UPDATE qa_execution_attempts SET status=?,summary=? WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?').run(status,summary,...scope,attemptId);
      this.#database.prepare('UPDATE qa_runs SET execution_status=?,summary=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?').run(status,summary,now,...scope);
      return {...result,status:'recovered' as const};
    }).immediate();
  }

  assertExecutionOwner(projectInput: unknown, runId: string, attemptId: string, ownerInput: string, requestIdInput: string): void {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    const requestId = ensureString(requestIdInput, 'execution result request ID', 256);
    this.#findRun(project, runId);
    const attempt = this.#database.prepare(
      'SELECT owner_id,status FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
    ).get(project.project_id, project.environment_id, runId, attemptId) as { owner_id: string; status: string } | undefined;
    if (!attempt) throw new QaPersistenceError('not_found', 'QA execution attempt was not found in this project and environment');
    if (attempt.owner_id !== owner) {
      throw new QaPersistenceError('active_owner_conflict', 'QA execution result is not owned by the active execution worker');
    }
    if (attempt.status !== 'claimed' && !this.#database.prepare(
      'SELECT 1 FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND request_id=?',
    ).get(project.project_id, project.environment_id, runId, attemptId, requestId)) {
      throw new QaPersistenceError('active_owner_conflict', 'QA execution result is not owned by an active execution worker');
    }
  }

  recordExecutionResult(projectInput: unknown, runId: string, attemptId: string, ownerInput: string, resultInput: QaExecutionResultInput): { created: boolean; result: QaExecutionResultInput } {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    const requestId = ensureString(resultInput.request_id, 'execution result request ID', 256);
    const scenarioId = ensureString(resultInput.scenario_id, 'execution result scenario ID', 128);
    let validatedResult: QaExecutionResultInput;
    try {
      validatedResult = QaExecutionResultInputSchema.parse(resultInput) as QaExecutionResultInput;
    } catch {
      throw new QaPersistenceError('invalid_request', 'QA execution result does not match its bounded local schema');
    }
    const refs = (validatedResult.evidence_refs ?? []).map(reference => {
      const parsed = ExecutionReferenceSchema.parse(reference) as ExecutionReference;
      if (!compareProject(parsed.project, project)) throw new QaPersistenceError('environment_mismatch', 'QA execution evidence belongs to a different project or environment');
      return parsed;
    });
    if (refs.length > 100 || (validatedResult.reason !== undefined && Buffer.byteLength(validatedResult.reason, 'utf8') > 2000)) {
      throw new QaPersistenceError('capacity_exceeded', 'QA execution result exceeds the contract limit');
    }
    const normalized: QaExecutionResultInput = {
      request_id: requestId,
      scenario_id: scenarioId,
      outcome: validatedResult.outcome,
      evidence_refs: refs,
      ...(validatedResult.reason !== undefined ? { reason: validatedResult.reason } : {}),
    };
    const resultJson = boundedJson(normalized, 500_000, 'QA execution result');
    const resultHash = hashText(resultJson);
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const attempt = this.#database.prepare(
        'SELECT owner_id,status,manifest_json FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
      ).get(project.project_id, project.environment_id, runId, attemptId) as { owner_id: string; status: string; manifest_json: string } | undefined;
      if (!attempt) throw new QaPersistenceError('not_found', 'QA execution attempt was not found in this project and environment');
      if (attempt.owner_id !== owner) throw new QaPersistenceError('active_owner_conflict', 'QA execution result is not owned by the active execution worker');
      const existing = this.#database.prepare(
        'SELECT result_hash,result_json FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND request_id=?',
      ).get(project.project_id, project.environment_id, runId, attemptId, requestId) as { result_hash: string; result_json: string } | undefined;
      if (existing) {
        if (existing.result_hash !== resultHash) throw new QaPersistenceError('conflict', 'QA execution result idempotency key was reused with different data');
        return { created: false, result: parseJson<QaExecutionResultInput>(existing.result_json, 'QA execution result') };
      }
      if (attempt.status !== 'claimed') throw new QaPersistenceError('active_owner_conflict', 'QA execution result is not owned by an active execution worker');
      const manifest = ExecutionHandoffManifestSchema.parse(parseJson(attempt.manifest_json, 'execution handoff')) as ExecutionHandoffManifest;
      if (!manifest.decision.selected_scenario_ids.includes(scenarioId)) throw new QaPersistenceError('invalid_scenario', 'QA execution result references a scenario outside the approved selection');
      for (const reference of refs) {
        const known = this.#database.prepare(
          'SELECT 1 FROM qa_validated_references WHERE project_id=? AND environment_id=? AND run_id=? AND kind=? AND reference_id=? AND revision=?',
        ).get(project.project_id, project.environment_id, runId, reference.kind, reference.reference_id, reference.revision);
        if (!known) throw new QaPersistenceError('invalid_reference', 'QA execution result contains an unvalidated evidence reference');
      }
      this.#database.prepare(
        'INSERT INTO qa_execution_results(project_id,environment_id,run_id,attempt_id,request_id,scenario_id,outcome,result_hash,result_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).run(project.project_id, project.environment_id, runId, attemptId, requestId, scenarioId, normalized.outcome, resultHash, resultJson, now);
      return { created: true, result: normalized };
    }).immediate();
  }

  finishExecution(projectInput: unknown, runId: string, attemptId: string, ownerInput: string, outcome: 'completed' | 'partial' | 'blocked' | 'cancelled', summary: string): void {
    const project = this.#assertProject(projectInput);
    const owner = stableOwner(ownerInput);
    ensureString(summary, 'execution summary', 500);
    const now = this.#nowIso();
    this.#database.transaction(() => {
      const attempt = this.#database.prepare(
        'SELECT owner_id,status,manifest_json FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
      ).get(project.project_id, project.environment_id, runId, attemptId) as { owner_id: string; status: string; manifest_json: string } | undefined;
      if (!attempt) throw new QaPersistenceError('not_found', 'QA execution attempt was not found in this project and environment');
      if (attempt.owner_id !== owner) throw new QaPersistenceError('active_owner_conflict', 'QA execution attempt is not owned by this worker');
      if (attempt.status === outcome) {
        const existingSummary = this.#database.prepare(
          'SELECT summary FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
        ).get(project.project_id, project.environment_id, runId, attemptId) as { summary: string | null };
        if (existingSummary.summary === summary) return;
        throw new QaPersistenceError('conflict', 'QA execution attempt was already finished with a different summary');
      }
      if (attempt.status !== 'claimed') throw new QaPersistenceError('active_owner_conflict', 'QA execution attempt is not active');
      if (outcome === 'completed') {
        const manifest = ExecutionHandoffManifestSchema.parse(parseJson(attempt.manifest_json, 'execution handoff')) as ExecutionHandoffManifest;
        const count = (this.#database.prepare(
          'SELECT count(*) count FROM qa_execution_results WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
        ).get(project.project_id, project.environment_id, runId, attemptId) as { count: number }).count;
        if (count !== manifest.decision.selected_scenario_ids.length) throw new QaPersistenceError('invalid_state', 'Completed QA execution requires one result for every approved scenario');
      }
      this.#database.prepare(
        'UPDATE qa_execution_attempts SET status=?,summary=?,finished_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND owner_id=?',
      ).run(outcome, summary, now, project.project_id, project.environment_id, runId, attemptId, owner);
      this.#database.prepare(
        'UPDATE qa_runs SET execution_status=?,summary=?,finished_at=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
      ).run(outcome, summary, now, now, project.project_id, project.environment_id, runId);
    }).immediate();
  }

  recoverInterrupted(projectInput: unknown): { generation_released: number; execution_interrupted: number } {
    const project = this.#assertProject(projectInput);
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const generation = this.#database.prepare(
        'UPDATE qa_runs SET active_job_owner=NULL,owner_lease_expires_at=NULL,updated_at=?,progress_json=json_set(progress_json,\'$.resumed\',1) WHERE project_id=? AND environment_id=? AND generation_status IN (\'generating\',\'revising\') AND execution_status=\'not_started\' AND active_job_owner IS NOT NULL',
      ).run(now, project.project_id, project.environment_id).changes;
      const interrupted = this.#database.prepare(
        'UPDATE qa_execution_attempts SET status=\'interrupted\',finished_at=?,summary=\'Interrupted; reconciliation required.\' WHERE project_id=? AND environment_id=? AND status=\'claimed\'',
      ).run(now, project.project_id, project.environment_id).changes;
      if (interrupted) {
        this.#database.prepare(
          'UPDATE qa_runs SET execution_status=\'blocked\',summary=\'Interrupted execution requires reconciliation.\',failure_json=?,updated_at=? WHERE project_id=? AND environment_id=? AND execution_status=\'executing\'',
        ).run(canonicalJson({ code: 'execution_failed', message: 'Execution was interrupted; reconcile it before retrying.', retryable: false }), now, project.project_id, project.environment_id);
      }
      return { generation_released: generation, execution_interrupted: interrupted };
    }).immediate();
  }

  reconcileInterruptedExecution(projectInput: unknown, runId: string, attemptId: string, idempotencyKeyInput: string, resolution: QaExecutionResolution, details = ''): { created: boolean; resolution: QaExecutionResolution } {
    const project = this.#assertProject(projectInput);
    const idempotencyKey = ensureString(idempotencyKeyInput, 'reconciliation idempotency key', 256);
    if (!['retry', 'completed', 'partial', 'blocked', 'cancelled'].includes(resolution)) throw new QaPersistenceError('invalid_request', 'QA execution reconciliation resolution is invalid');
    if (typeof details !== 'string' || Buffer.byteLength(details, 'utf8') > 10_000) throw new QaPersistenceError('invalid_request', 'QA execution reconciliation details are invalid');
    const now = this.#nowIso();
    return this.#database.transaction(() => {
      const attempt = this.#database.prepare(
        'SELECT status FROM qa_execution_attempts WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
      ).get(project.project_id, project.environment_id, runId, attemptId) as { status: string } | undefined;
      if (!attempt) throw new QaPersistenceError('not_found', 'QA execution attempt was not found in this project and environment');
      const payload = { resolution, details };
      const payloadJson = canonicalJson(payload);
      const payloadHash = hashText(payloadJson);
      const existing = this.#database.prepare(
        'SELECT resolution,details_json FROM qa_execution_reconciliations WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=? AND idempotency_key=?',
      ).get(project.project_id, project.environment_id, runId, attemptId, idempotencyKey) as { resolution: QaExecutionResolution; details_json: string } | undefined;
      if (existing) {
        if (existing.resolution !== resolution || existing.details_json !== payloadJson) throw new QaPersistenceError('conflict', 'QA reconciliation idempotency key was used with different data');
        return { created: false, resolution };
      }
      if (attempt.status !== 'interrupted') throw new QaPersistenceError('invalid_state', 'Only interrupted QA execution can be reconciled');
      this.#database.prepare(
        'INSERT INTO qa_execution_reconciliations(project_id,environment_id,run_id,attempt_id,reconciliation_id,idempotency_key,resolution,details_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(project.project_id, project.environment_id, runId, attemptId, this.#newId(), idempotencyKey, resolution, payloadJson, now);
      if (resolution === 'retry') {
        this.#database.prepare(
          'UPDATE qa_execution_attempts SET status=\'reconciled_retry\',summary=\'Reconciled as safe to retry.\' WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
        ).run(project.project_id, project.environment_id, runId, attemptId);
        this.#database.prepare(
          'UPDATE qa_runs SET execution_status=\'not_started\',summary=\'Interrupted execution was reconciled; a new attempt may be claimed.\',failure_json=NULL,finished_at=NULL,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
        ).run(now, project.project_id, project.environment_id, runId);
      } else {
        this.#database.prepare(
          'UPDATE qa_execution_attempts SET status=?,summary=?,finished_at=? WHERE project_id=? AND environment_id=? AND run_id=? AND attempt_id=?',
        ).run(resolution, details || 'Execution reconciled.', now, project.project_id, project.environment_id, runId, attemptId);
        this.#database.prepare(
          'UPDATE qa_runs SET execution_status=?,summary=?,finished_at=?,updated_at=? WHERE project_id=? AND environment_id=? AND run_id=?',
        ).run(resolution, details || 'Execution reconciled.', now, now, project.project_id, project.environment_id, runId);
      }
      return { created: true, resolution };
    }).immediate();
  }

  purgeExpired(projectInput: unknown, retentionDays: number, nowInput: Date = this.#now()): { runs_deleted: number; stage_results_deleted: number } {
    const project = this.#assertProject(projectInput);
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) throw new QaPersistenceError('invalid_request', 'QA retention days must be between 1 and 3650');
    if (!(nowInput instanceof Date) || !Number.isFinite(nowInput.getTime())) throw new QaPersistenceError('invalid_request', 'QA retention cutoff time is invalid');
    const cutoff = new Date(nowInput.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    return this.#database.transaction(() => {
      const runsDeleted = this.#database.prepare(
        'DELETE FROM qa_runs WHERE project_id=? AND environment_id=? AND created_at<? AND active_job_owner IS NULL AND ((generation_status IN (\'rejected\',\'blocked\',\'cancelled\') AND execution_status=\'not_started\') OR execution_status IN (\'completed\',\'partial\',\'cancelled\') OR (execution_status=\'blocked\' AND NOT EXISTS (SELECT 1 FROM qa_execution_attempts a WHERE a.project_id=qa_runs.project_id AND a.environment_id=qa_runs.environment_id AND a.run_id=qa_runs.run_id AND a.status=\'interrupted\')))',
      ).run(project.project_id, project.environment_id, cutoff).changes;
      const stagesDeleted = this.#database.prepare(
        'DELETE FROM qa_stage_results WHERE project_id=? AND environment_id=? AND last_used_at<? AND NOT EXISTS (SELECT 1 FROM qa_run_stages r WHERE r.project_id=qa_stage_results.project_id AND r.environment_id=qa_stage_results.environment_id AND r.stage=qa_stage_results.stage AND r.input_hash=qa_stage_results.input_hash)',
      ).run(project.project_id, project.environment_id, cutoff).changes;
      return { runs_deleted: runsDeleted, stage_results_deleted: stagesDeleted };
    }).immediate();
  }

}

function readPlaywrightFollowup(raw: string | null | undefined): PlaywrightFollowup | undefined {
  if (!raw) return undefined;
  const parsed = PlaywrightFollowupReport.safeParse(parseJson(raw, 'Playwright follow-up'));
  return parsed.success ? parsed.data : undefined;
}
