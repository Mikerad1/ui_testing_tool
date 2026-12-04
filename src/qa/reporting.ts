import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { safePath } from '../config/config.js';
import {
  CoverageReportSchema,
  McpResultRequestSchema,
  QaProjectIdentitySchema,
  SourceRefSchema,
  type CoverageReport,
  type Decision,
  type ExecutionReference,
  type QaProjectIdentity,
  type Scenario,
  type SourceRef,
} from './contracts/index.js';
import { type QaExecutionAttemptSnapshot, type QaReportRunSnapshot } from './persistence.js';
import { parseGherkin, renderScenario } from './validation.js';
import { ContextPackBuildResultSchema, summarizeContextPackBuild } from './context-pack-builder.js';

export type QaReportState = 'draft' | 'reviewed' | 'executed' | 'failed' | 'blocked' | 'cancelled';
export type QaReportScenarioStatus = 'draft' | 'approved' | 'changes_requested' | 'rejected' | 'executing' | 'passed' | 'failed' | 'blocked' | 'not_run' | 'cancelled';
export type QaReportAvailability<T> = { status: 'available'; items: readonly T[] } | { status: 'unavailable'; items: readonly []; reason?: string };

export type QaReportRisk = { risk_id: string; category: string; summary: string; source_refs?: readonly SourceRef[] };
export type QaReportOmission = { item_id: string; reason: string; source_refs?: readonly SourceRef[] };
export type QaReportQuestion = { question_id: string; text: string; requirement_ids?: readonly string[]; source_refs?: readonly SourceRef[] };
export type QaReportSupplement = {
  change_risks?: QaReportAvailability<QaReportRisk>;
  context_omissions?: QaReportAvailability<QaReportOmission>;
  unresolved_questions?: QaReportAvailability<QaReportQuestion>;
  context_budget?: ReturnType<typeof summarizeContextPackBuild>;
};

export interface QaReportSupplementPort {
  getSupplement(input: { project: QaProjectIdentity; run_id: string; scenario_set_revision?: string }): Promise<QaReportSupplement>;
}

export type QaReportScenario = {
  scenario: Scenario;
  status: QaReportScenarioStatus;
  outcome?: 'passed' | 'failed' | 'blocked' | 'not_run';
  evidence_refs: readonly ExecutionReference[];
  attempts: readonly { attempt_number: number; outcome: 'passed' | 'failed' | 'blocked' | 'not_run' }[];
};

export type QaReportCoverage = {
  generated: CoverageReport;
  approved_only: CoverageReport;
  observed_pass: CoverageReport;
};

export type QaReportDocument = {
  schema_version: 1;
  project: QaProjectIdentity;
  run_id: string;
  state: QaReportState;
  created_at: string;
  updated_at: string;
  scenario_set_revision?: string;
  summary: string;
  source_refs: readonly SourceRef[];
  review?: {
    decision: Decision['decision'];
    decision_id: string;
    decided_at: string;
    rationale: string;
    scenario_set_revision: string;
    matches_current_revision: boolean;
    selected_scenario_ids: readonly string[];
  };
  coverage: QaReportCoverage;
  token_usage: Readonly<Record<string, number>>;
  context_budget?: ReturnType<typeof summarizeContextPackBuild>;
  scenarios: readonly QaReportScenario[];
  execution_attempts: readonly QaExecutionAttemptSnapshot[];
  change_risks: QaReportAvailability<QaReportRisk>;
  context_omissions: QaReportAvailability<QaReportOmission>;
  unresolved_questions: QaReportAvailability<QaReportQuestion>;
  failure?: { code: string };
};

export type QaReportFormat = 'markdown' | 'json' | 'gherkin';
export type QaReportArtifactRef = {
  format: QaReportFormat;
  path: string;
  sha256: string;
  byte_length: number;
};

export type QaReportScenarioSummary = {
  scenario_id: string;
  revision: number;
  title: string;
  summary: string;
  confidence: number;
  status: QaReportScenarioStatus;
  evidence_count: number;
};

export type QaReportResultSection<T> =
  | { status: 'unavailable'; items: readonly []; total_count: 0; truncated: false }
  | { status: 'available'; items: readonly T[]; total_count: number; truncated: boolean };

export type QaReportResultView = {
  project: QaProjectIdentity;
  run_id: string;
  status: QaReportState;
  summary: string;
  coverage: {
    generated: CoverageCounts;
    approved_only: CoverageCounts;
    observed_pass: CoverageCounts;
  };
  token_usage: Readonly<Record<string, number>>;
  token_usage_truncated: boolean;
  context_budget?: ReturnType<typeof summarizeContextPackBuild>;
  sections: {
    change_risks: QaReportResultSection<QaReportRisk>;
    context_omissions: QaReportResultSection<QaReportOmission>;
    unresolved_questions: QaReportResultSection<QaReportQuestion>;
    execution: { attempts: readonly { attempt_number: number; status: string; result_count: number }[]; total_attempts: number; truncated: boolean };
  };
  scenarios: readonly QaReportScenarioSummary[];
  artifact_refs: readonly QaReportArtifactRef[];
  next_cursor?: string;
};

export interface QaReportDataPort {
  getReportSnapshot(project: QaProjectIdentity, runId: string): QaReportRunSnapshot;
  readStageResult?(project: QaProjectIdentity, runId: string, stage: string): { payload: unknown } | null;
}

export type QaReportLimits = { max_file_bytes?: number; max_total_bytes?: number; max_result_page_bytes?: number };
export type QaReportServiceOptions = {
  data: QaReportDataPort;
  project_root: string;
  artifact_directory?: string;
  limits?: QaReportLimits;
  supplement?: QaReportSupplementPort;
  known_secrets?: readonly string[];
};

export type QaReportPreview = { document: QaReportDocument; markdown: string; json: string; gherkin: string };
export type QaReportExportResult = { document: QaReportDocument; artifact_refs: readonly QaReportArtifactRef[]; reused: boolean };

export class QaReportError extends Error {
  constructor(readonly code: 'invalid_request' | 'not_found' | 'environment_mismatch' | 'invalid_cursor' | 'capacity_exceeded' | 'path_conflict' | 'path_invalid' | 'invalid_gherkin', message: string) {
    super(message);
    this.name = 'QaReportError';
  }
}

const defaultMaxFileBytes = 10_000_000;
const defaultMaxTotalBytes = 100_000_000;
const defaultMaxResultBytes = 65_536;
const sectionItemLimit = 10;

export function buildQaReportDocument(
  snapshot: QaReportRunSnapshot,
  supplement: QaReportSupplement = {},
  knownSecrets: readonly string[] = [],
): QaReportDocument {
  const { run } = snapshot;
  const decision = snapshot.latest_decision;
  const requirementIds = [...new Set([
    ...(run.coverage?.covered_requirement_ids ?? []),
    ...(run.coverage?.uncovered_requirement_ids ?? []),
    ...(!run.coverage ? run.request.requirement_ids : []),
  ])].sort(compare);
  const currentRevisionMatches = Boolean(decision && decision.scenario_set_revision === run.scenario_set_revision
    && decision.scenario_revisions.length === run.scenarios.length
    && decision.scenario_revisions.every(reviewed => {
      const current = run.scenarios.find(scenario => scenario.scenario_id === reviewed.scenario_id);
      return current?.revision === reviewed.revision && current.content_hash.toLowerCase() === reviewed.content_hash.toLowerCase();
    }));
  const approvedIds = decision?.decision === 'approve_and_execute' && currentRevisionMatches
    ? new Set(decision.selected_scenario_ids)
    : new Set<string>();
  const resultHistory = new Map<string, Array<{ attempt_number: number; result: QaExecutionAttemptSnapshot['results'][number] }>>();
  for (const attempt of snapshot.execution_attempts) {
    for (const result of attempt.results) {
      const scenario = run.scenarios.find(item => item.scenario_id === result.scenario_id);
      const approvedRevision = attempt.selected_scenario_revisions.find(item => item.scenario_id === result.scenario_id);
      if (!scenario || !approvedRevision || scenario.revision !== approvedRevision.revision || scenario.content_hash.toLowerCase() !== approvedRevision.content_hash.toLowerCase()) continue;
      const entries = resultHistory.get(result.scenario_id) ?? [];
      entries.push({ attempt_number: attempt.attempt_number, result });
      resultHistory.set(result.scenario_id, entries);
    }
  }
  const lastResult = new Map<string, { attempt_number: number; result: QaExecutionAttemptSnapshot['results'][number] }>();
  for (const [scenarioId, entries] of resultHistory) {
    entries.sort((a, b) => a.attempt_number - b.attempt_number);
    const latest = entries.at(-1);
    if (latest) lastResult.set(scenarioId, latest);
  }
  const scenarios: QaReportScenario[] = run.scenarios.map(scenario => {
    const latest = lastResult.get(scenario.scenario_id);
    const entries = resultHistory.get(scenario.scenario_id) ?? [];
    let status: QaReportScenarioStatus = 'draft';
    if (decision?.decision === 'reject') status = 'rejected';
    else if (decision?.decision === 'request_changes') status = 'changes_requested';
    else if (latest) status = latest.result.outcome;
    else if (approvedIds.has(scenario.scenario_id) && run.lifecycle.execution_status === 'executing') status = 'executing';
    else if (approvedIds.has(scenario.scenario_id) && run.lifecycle.execution_status === 'cancelled') status = 'cancelled';
    else if (approvedIds.has(scenario.scenario_id) && run.lifecycle.execution_status === 'blocked') status = 'blocked';
    else if (approvedIds.has(scenario.scenario_id)) status = 'approved';
    else if (decision?.decision === 'approve_and_execute' && currentRevisionMatches) status = 'not_run';
    return {
      scenario,
      status,
      ...(latest ? { outcome: latest.result.outcome } : {}),
      evidence_refs: entries.flatMap(entry => entry.result.evidence_refs ?? []),
      attempts: entries.map(entry => ({ attempt_number: entry.attempt_number, outcome: entry.result.outcome })),
    };
  });
  const generated = run.coverage ?? makeCoverage(requirementIds, new Set<string>());
  const approvedCoverage = makeCoverage(requirementIds, new Set(scenarios.filter(item => approvedIds.has(item.scenario.scenario_id)).flatMap(item => item.scenario.requirement_ids)));
  const passingCoverage = makeCoverage(requirementIds, new Set(scenarios.filter(item => item.status === 'passed').flatMap(item => item.scenario.requirement_ids)));
  const state = reportState(run.lifecycle, Boolean(run.failure), Boolean(decision));
  const summary = `QA run ${run.run_id} is ${state}: ${scenarios.length} scenario(s), ${generated.covered_requirement_ids.length}/${generated.total_requirements} generated requirement(s) covered.`;
  const refs = uniqueSourceRefs([
    ...run.request.source_refs,
    ...run.scenarios.flatMap(scenario => scenario.source_refs),
    ...(decision?.provenance.source_refs ?? []),
    ...snapshot.execution_attempts.flatMap(attempt => attempt.results.flatMap(result => (result.evidence_refs ?? []).map(reference => sourceRefFromExecution(reference)))),
  ]);
  const failureCode = readFailureCode(run.failure);
  const reportAttempts: QaExecutionAttemptSnapshot[] = snapshot.execution_attempts.map(attempt => ({
    attempt_id: attempt.attempt_id,
    attempt_number: attempt.attempt_number,
    status: attempt.status,
    started_at: attempt.started_at,
    ...(attempt.finished_at ? { finished_at: attempt.finished_at } : {}),
    scenario_set_revision: attempt.scenario_set_revision,
    selected_scenario_revisions: attempt.selected_scenario_revisions,
    results: attempt.results.map(result => ({
      request_id: result.request_id,
      scenario_id: result.scenario_id,
      outcome: result.outcome,
      ...(result.evidence_refs ? { evidence_refs: result.evidence_refs } : {}),
    })),
  }));
  const doc: QaReportDocument = {
    schema_version: 1,
    project: run.project,
    run_id: run.run_id,
    state,
    created_at: run.created_at,
    updated_at: run.updated_at,
    ...(run.scenario_set_revision ? { scenario_set_revision: run.scenario_set_revision } : {}),
    summary,
    source_refs: refs,
    ...(decision ? {
      review: {
        decision: decision.decision,
        decision_id: decision.decision_id,
        decided_at: decision.decided_at,
        rationale: decision.rationale,
        scenario_set_revision: decision.scenario_set_revision,
        matches_current_revision: currentRevisionMatches,
        selected_scenario_ids: [...decision.selected_scenario_ids].sort(compare),
      },
    } : {}),
    coverage: { generated, approved_only: approvedCoverage, observed_pass: passingCoverage },
    token_usage: run.token_usage,
    ...(supplement.context_budget ? { context_budget: supplement.context_budget } : {}),
    scenarios,
    execution_attempts: reportAttempts,
    change_risks: normalizeAvailability(supplement.change_risks, knownSecrets),
    context_omissions: normalizeAvailability(supplement.context_omissions, knownSecrets),
    unresolved_questions: normalizeAvailability(supplement.unresolved_questions ?? failureQuestions(run.failure), knownSecrets),
    ...(failureCode ? { failure: { code: failureCode } } : {}),
  };
  return sanitizeDeep(doc, knownSecrets) as QaReportDocument;
}

export function renderQaReport(document: QaReportDocument): Omit<QaReportPreview, 'document'> {
  const markdown = renderMarkdown(document);
  const json = `${stableJson(document, 2)}\n`;
  const gherkin = renderGherkin(document);
  const parsed = parseGherkin(gherkin);
  if (!parsed.ok) throw new QaReportError('invalid_gherkin', 'QA report Gherkin failed validation.');
  return { markdown, json, gherkin };
}

/** Build the only report text intended for external publication; it contains no scenario/source prose. */
export function buildQaReportPublicationSummary(document: QaReportDocument, refs: readonly QaReportArtifactRef[]): string {
  const counts = new Map<string, number>();
  for (const scenario of document.scenarios) counts.set(scenario.status, (counts.get(scenario.status) ?? 0) + 1);
  const lines = [
    `QA report for run ${document.run_id}`,
    `Status: ${document.state}`,
    `Generated coverage: ${document.coverage.generated.covered_requirement_ids.length}/${document.coverage.generated.total_requirements} (${document.coverage.generated.coverage_percent}%)`,
    `Approved-only coverage: ${document.coverage.approved_only.covered_requirement_ids.length}/${document.coverage.approved_only.total_requirements} (${document.coverage.approved_only.coverage_percent}%)`,
    `Observed pass coverage: ${document.coverage.observed_pass.covered_requirement_ids.length}/${document.coverage.observed_pass.total_requirements} (${document.coverage.observed_pass.coverage_percent}%)`,
    `Scenario outcomes: ${[...counts].sort(([left], [right]) => compare(left, right)).map(([state, count]) => `${state}=${count}`).join(', ') || 'none'}`,
    `Local artifacts: ${refs.map(ref => ref.path).join(', ') || 'not exported'}`,
  ];
  return lines.join('\n').slice(0, 6_000);
}

export class QaReportingService {
  readonly #data: QaReportDataPort;
  readonly #root: string;
  readonly #artifactDirectory: string;
  readonly #limits: Required<QaReportLimits>;
  readonly #supplement?: QaReportSupplementPort;
  readonly #knownSecrets: readonly string[];

  constructor(options: QaReportServiceOptions) {
    this.#data = options.data;
    this.#root = path.resolve(options.project_root);
    this.#artifactDirectory = options.artifact_directory ?? './.umb/artifacts';
    this.#limits = {
      max_file_bytes: options.limits?.max_file_bytes ?? defaultMaxFileBytes,
      max_total_bytes: options.limits?.max_total_bytes ?? defaultMaxTotalBytes,
      max_result_page_bytes: options.limits?.max_result_page_bytes ?? defaultMaxResultBytes,
    };
    if (this.#limits.max_file_bytes > 100_000_000 || this.#limits.max_total_bytes > 1_000_000_000 || this.#limits.max_result_page_bytes < 1_024 || this.#limits.max_result_page_bytes > 262_144
      || Object.values(this.#limits).some(value => !Number.isInteger(value) || value < 1)) throw new QaReportError('invalid_request', 'QA report limits are outside the supported bounds.');
    this.#supplement = options.supplement;
    this.#knownSecrets = (options.known_secrets ?? []).filter(secret => secret.length > 0);
  }

  async preview(projectInput: QaProjectIdentity, runId: string): Promise<QaReportPreview> {
    const document = await this.#document(projectInput, runId);
    return { document, ...renderQaReport(document) };
  }

  async export(projectInput: QaProjectIdentity, runId: string, options: { overwrite?: boolean } = {}): Promise<QaReportExportResult> {
    const preview = await this.preview(projectInput, runId);
    const files = reportFiles(preview);
    const totalBytes = files.reduce((total, file) => total + Buffer.byteLength(file.content, 'utf8'), 0);
    if (files.some(file => Buffer.byteLength(file.content, 'utf8') > this.#limits.max_file_bytes) || totalBytes > this.#limits.max_total_bytes) {
      throw new QaReportError('capacity_exceeded', 'QA report exceeds the configured artifact size limit.');
    }
    const identity = safeRunSegment(runId);
    const digest = createHash('sha256').update(files.map(file => `${file.name}\0${file.content}`).join('\0')).digest('hex');
    const relativeDirectory = path.relative(this.#root, path.resolve(this.#root, this.#artifactDirectory, '.umb-managed', 'qa-reports', identity, digest.slice(0, 32)));
    const destination = await safePath(this.#root, relativeDirectory);
    const parent = path.dirname(destination);
    await mkdir(parent, { recursive: true });
    await safePath(this.#root, path.dirname(relativeDirectory), false);
    let existing = false;
    try {
      const info = await lstat(destination);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new QaReportError('path_invalid', 'QA report destination is not a regular project directory.');
      existing = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (existing) {
      const same = await this.#existingMatches(relativeDirectory, files);
      if (same) return { document: preview.document, artifact_refs: this.#artifactRefs(relativeDirectory, files), reused: true };
      if (!options.overwrite) throw new QaReportError('path_conflict', 'QA report files already exist with different content; pass overwrite: true to replace them.');
      await this.#replaceExisting(relativeDirectory, files);
      return { document: preview.document, artifact_refs: this.#artifactRefs(relativeDirectory, files), reused: false };
    }
    const stagingRelative = path.join(path.dirname(relativeDirectory), `.qa-report-${randomUUID()}`);
    const staging = await safePath(this.#root, stagingRelative);
    await mkdir(staging, { recursive: false });
    try {
      for (const file of files) await writeFile(path.join(staging, file.name), file.content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      await safePath(this.#root, stagingRelative, false);
      await rename(staging, destination);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ENOTEMPTY') {
        const same = await this.#existingMatches(relativeDirectory, files);
        if (same) return { document: preview.document, artifact_refs: this.#artifactRefs(relativeDirectory, files), reused: true };
        throw new QaReportError('path_conflict', 'QA report destination changed during export.');
      }
      throw error;
    }
    return { document: preview.document, artifact_refs: this.#artifactRefs(relativeDirectory, files), reused: false };
  }

  async getResultView(requestInput: unknown): Promise<QaReportResultView> {
    let request: ReturnType<typeof McpResultRequestSchema.parse>;
    try {
      request = McpResultRequestSchema.parse(requestInput);
    } catch {
      throw new QaReportError('invalid_request', 'QA report result request is invalid.');
    }
    const doc = await this.#document(request.project, request.run_id);
    const preview = renderQaReport(doc);
    const files = reportFiles(preview);
    const artifacts = await this.#existingArtifactRefs(request.run_id, files);
    const offset = decodeCursor(request.cursor, request.run_id);
    if (offset > doc.scenarios.length) throw new QaReportError('invalid_cursor', 'QA report result cursor is outside the scenario page range.');
    const pageSize = Math.min(request.page_size, 25);
    const summaries = doc.scenarios.slice(offset, offset + pageSize).map(item => ({
      scenario_id: item.scenario.scenario_id,
      revision: item.scenario.revision,
      title: item.scenario.title.slice(0, 300),
      summary: (item.scenario.description || item.scenario.title).slice(0, 300),
      confidence: item.scenario.confidence,
      status: item.status,
      evidence_count: item.evidence_refs.length,
    }));
    const view: QaReportResultView = {
      project: doc.project,
      run_id: doc.run_id,
      status: doc.state,
      summary: doc.summary.slice(0, 500),
      coverage: {
        generated: coverageCounts(doc.coverage.generated),
        approved_only: coverageCounts(doc.coverage.approved_only),
        observed_pass: coverageCounts(doc.coverage.observed_pass),
      },
      token_usage: boundedTokenUsage(doc.token_usage),
      token_usage_truncated: Object.keys(doc.token_usage).length > 50,
      ...(doc.context_budget ? { context_budget: doc.context_budget } : {}),
      sections: {
        change_risks: truncateAvailability(doc.change_risks),
        context_omissions: truncateAvailability(doc.context_omissions),
        unresolved_questions: truncateAvailability(doc.unresolved_questions),
        execution: {
          attempts: doc.execution_attempts.slice(-10).map(attempt => ({ attempt_number: attempt.attempt_number, status: attempt.status, result_count: attempt.results.length })),
          total_attempts: doc.execution_attempts.length,
          truncated: doc.execution_attempts.length > 10,
        },
      },
      scenarios: summaries,
      artifact_refs: artifacts,
      ...(offset + summaries.length < doc.scenarios.length ? { next_cursor: encodeCursor(doc.run_id, offset + summaries.length) } : {}),
    };
    return boundResultView(view, this.#limits.max_result_page_bytes, offset, doc.scenarios.length);
  }

  async #document(projectInput: QaProjectIdentity, runId: string): Promise<QaReportDocument> {
    let project: QaProjectIdentity;
    try {
      project = QaProjectIdentitySchema.parse(projectInput) as QaProjectIdentity;
    } catch {
      throw new QaReportError('invalid_request', 'QA report project identity is invalid.');
    }
    let snapshot: QaReportRunSnapshot;
    try {
      snapshot = this.#data.getReportSnapshot(project, runId);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'not_found') throw new QaReportError('not_found', 'QA report run was not found in this project and environment.');
      if (code === 'environment_mismatch') throw new QaReportError('environment_mismatch', 'QA report run belongs to a different project or environment.');
      throw error;
    }
    if (snapshot.run.run_id !== runId) throw new QaReportError('not_found', 'QA report run was not found in this project and environment.');
    if (snapshot.run.project.project_id !== project.project_id || snapshot.run.project.environment_id !== project.environment_id) {
      throw new QaReportError('environment_mismatch', 'QA report run belongs to a different project or environment.');
    }
    let supplement: QaReportSupplement = {};
    if (this.#supplement) {
      try {
        const supplied = await this.#supplement.getSupplement({ project, run_id: runId, ...(snapshot.run.scenario_set_revision ? { scenario_set_revision: snapshot.run.scenario_set_revision } : {}) });
        if (supplied && typeof supplied === 'object' && !Array.isArray(supplied)) supplement = supplied;
      } catch {
        supplement = {};
      }
    }
    const contextStage = this.#data.readStageResult?.(project, runId, 'context_pack');
    const contextBuild = ContextPackBuildResultSchema.safeParse(contextStage?.payload);
    if (contextBuild.success) {
      const contextBudget = summarizeContextPackBuild(contextBuild.data);
      const contextOmissions = contextBudget.samples.map(sample => ({ item_id: sample.item_id, reason: `${sample.action}:${sample.reason}` }));
      supplement = {
        ...supplement,
        context_budget: contextBudget,
        ...(contextOmissions.length ? { context_omissions: { status: 'available', items: contextOmissions } } : {}),
      };
    }
    return buildQaReportDocument(snapshot, supplement, this.#knownSecrets);
  }

  async #existingMatches(relativeDirectory: string, files: readonly RenderedFile[]): Promise<boolean> {
    const safeDestination = await safePath(this.#root, relativeDirectory, false);
    for (const file of files) {
      const filename = path.join(safeDestination, file.name);
      const info = await lstat(filename).catch(() => undefined);
      if (!info || !info.isFile() || info.isSymbolicLink()) return false;
      const content = await readFile(filename, 'utf8');
      if (content !== file.content) return false;
    }
    return true;
  }

  async #replaceExisting(relativeDirectory: string, files: readonly RenderedFile[]): Promise<void> {
    const safeDestination = await safePath(this.#root, relativeDirectory, false);
    const stagingRelative = path.join(relativeDirectory, `.replace-${randomUUID()}`);
    const staging = await safePath(this.#root, stagingRelative);
    await mkdir(staging, { recursive: false });
    try {
      for (const file of files) await writeFile(path.join(staging, file.name), file.content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      for (const file of files) {
        const target = path.join(safeDestination, file.name);
        const existing = await lstat(target).catch(() => undefined);
        if (existing?.isSymbolicLink() || (existing && !existing.isFile())) throw new QaReportError('path_invalid', 'QA report target must be a regular file.');
        await rename(path.join(staging, file.name), target);
      }
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  #artifactRefs(relativeDirectory: string, files: readonly RenderedFile[]): QaReportArtifactRef[] {
    return files.map(file => ({ format: file.format, path: path.join(relativeDirectory, file.name).split(path.sep).join('/'), sha256: createHash('sha256').update(file.content, 'utf8').digest('hex'), byte_length: Buffer.byteLength(file.content, 'utf8') }));
  }

  async #existingArtifactRefs(runId: string, files: readonly RenderedFile[]): Promise<QaReportArtifactRef[]> {
    const digest = createHash('sha256').update(files.map(file => `${file.name}\0${file.content}`).join('\0')).digest('hex');
    const relativeDirectory = path.relative(this.#root, path.resolve(this.#root, this.#artifactDirectory, '.umb-managed', 'qa-reports', safeRunSegment(runId), digest.slice(0, 32)));
    const same = await this.#existingMatches(relativeDirectory, files).catch(() => false);
    return same ? this.#artifactRefs(relativeDirectory, files) : [];
  }
}

type CoverageCounts = { total_requirements: number; covered_count: number; uncovered_count: number; coverage_percent: number };
type RenderedFile = { name: string; format: QaReportFormat; content: string };

function reportState(lifecycle: QaReportRunSnapshot['run']['lifecycle'], hasFailure: boolean, hasDecision: boolean): QaReportState {
  if (lifecycle.generation_status === 'cancelled' || lifecycle.execution_status === 'cancelled') return 'cancelled';
  if ((lifecycle.generation_status === 'blocked' || lifecycle.execution_status === 'blocked') && hasFailure) return 'failed';
  if (lifecycle.generation_status === 'blocked' || lifecycle.execution_status === 'blocked') return 'blocked';
  if (hasFailure) return 'failed';
  if (lifecycle.execution_status !== 'not_started') return 'executed';
  if (hasDecision || lifecycle.generation_status === 'rejected') return 'reviewed';
  return 'draft';
}

function makeCoverage(requirements: readonly string[], coveredInput: ReadonlySet<string>): CoverageReport {
  const sorted = [...new Set(requirements)].sort(compare);
  const covered = sorted.filter(id => coveredInput.has(id));
  const uncovered = sorted.filter(id => !coveredInput.has(id));
  return CoverageReportSchema.parse({
    total_requirements: sorted.length,
    covered_requirement_ids: covered,
    uncovered_requirement_ids: uncovered,
    coverage_percent: sorted.length === 0 ? 0 : Math.round(covered.length * 10_000 / sorted.length) / 100,
  }) as CoverageReport;
}

function uniqueSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const byKey = new Map<string, SourceRef>();
  for (const ref of refs) byKey.set(`${ref.source_type}\0${ref.source_id}\0${ref.revision}\0${ref.locator ?? ''}`, ref);
  return [...byKey.values()].sort((a, b) => compare(`${a.source_type}:${a.source_id}:${a.revision}:${a.locator ?? ''}`, `${b.source_type}:${b.source_id}:${b.revision}:${b.locator ?? ''}`));
}

function sourceRefFromExecution(reference: ExecutionReference): SourceRef {
  return { source_id: `${reference.kind}:${reference.reference_id}`, source_type: 'observed_evidence', revision: reference.revision, locator: `${reference.validated_by}@${reference.validated_at}` };
}

function readFailureCode(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const code = (input as Record<string, unknown>).code;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : undefined;
}

function failureQuestions(input: unknown): QaReportAvailability<QaReportQuestion> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const diagnostics = (input as Record<string, unknown>).diagnostics;
  if (!Array.isArray(diagnostics)) return undefined;
  const questions = diagnostics.flatMap(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const diagnostic = item as Record<string, unknown>;
    if (diagnostic.kind !== 'question' || typeof diagnostic.diagnostic_id !== 'string' || typeof diagnostic.message !== 'string') return [];
    return [{
      question_id: diagnostic.diagnostic_id,
      text: diagnostic.message,
      requirement_ids: Array.isArray(diagnostic.requirement_ids) ? diagnostic.requirement_ids.filter((value): value is string => typeof value === 'string') : [],
      source_refs: Array.isArray(diagnostic.source_refs) ? diagnostic.source_refs as SourceRef[] : [],
    }];
  });
  return questions.length ? { status: 'available', items: questions } : undefined;
}

function normalizeAvailability<T extends QaReportRisk | QaReportOmission | QaReportQuestion>(value: QaReportAvailability<T> | undefined, secrets: readonly string[]): QaReportAvailability<T> {
  if (!value || value.status !== 'available' || !Array.isArray(value.items)) return { status: 'unavailable', items: [] };
  const items = value.items.slice(0, 500).flatMap(item => normalizeSupplementItem(item, secrets) as T[]);
  return { status: 'available', items };
}

function normalizeSupplementItem<T extends QaReportRisk | QaReportOmission | QaReportQuestion>(item: T, secrets: readonly string[]): T[] {
  if (!item || typeof item !== 'object') return [];
  if ('risk_id' in item) {
    if (typeof item.risk_id !== 'string' || typeof item.category !== 'string' || typeof item.summary !== 'string') return [];
    return [{ risk_id: sanitizeText(item.risk_id.slice(0, 128), secrets), category: sanitizeText(item.category.slice(0, 64), secrets), summary: sanitizeText(item.summary.slice(0, 2000), secrets), ...(safeSourceRefs(item.source_refs, secrets) ? { source_refs: safeSourceRefs(item.source_refs, secrets) } : {}) } as T];
  }
  if ('item_id' in item) {
    if (typeof item.item_id !== 'string' || typeof item.reason !== 'string') return [];
    const refs = safeSourceRefs(item.source_refs, secrets);
    return [{ item_id: sanitizeText(item.item_id.slice(0, 128), secrets), reason: sanitizeText(item.reason.slice(0, 1000), secrets), ...(refs ? { source_refs: refs } : {}) } as T];
  }
  if (typeof item.question_id !== 'string' || typeof item.text !== 'string') return [];
  const refs = safeSourceRefs(item.source_refs, secrets);
  return [{
    question_id: sanitizeText(item.question_id.slice(0, 128), secrets),
    text: sanitizeText(item.text.slice(0, 2000), secrets),
    ...(Array.isArray(item.requirement_ids) ? { requirement_ids: item.requirement_ids.filter(value => typeof value === 'string').slice(0, 100).map(value => sanitizeText(value.slice(0, 128), secrets)) } : {}),
    ...(refs ? { source_refs: refs } : {}),
  } as T];
}

function safeSourceRefs(refs: readonly SourceRef[] | undefined, secrets: readonly string[]): SourceRef[] | undefined {
  if (!Array.isArray(refs)) return undefined;
  return refs.slice(0, 20).flatMap(ref => {
    const parsed = SourceRefSchema.safeParse(ref);
    if (!parsed.success) return [];
    return [sanitizeDeep(parsed.data, secrets) as SourceRef];
  });
}

function sanitizeDeep(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return sanitizeText(value, secrets);
  if (Array.isArray(value)) return value.map(item => sanitizeDeep(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, sanitizeDeep(child, secrets)]));
  }
  return value;
}

function sanitizeText(value: string, secrets: readonly string[]): string {
  let text = value;
  for (const secret of secrets) if (secret.length > 0) text = text.split(secret).join('[REDACTED]');
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/\b[a-z0-9_-]*(?:api[_-]?key|api[_-]?token|token|access[_-]?token|refresh[_-]?token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/giu, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED]')
    .slice(0, 20_000);
}

function renderMarkdown(doc: QaReportDocument): string {
  const lines = [
    '# QA Report',
    '',
    `- **Status:** ${doc.state}`,
    `- **Run:** ${doc.run_id}`,
    `- **Project / environment:** ${doc.project.project_id} / ${doc.project.environment_id}`,
    `- **Scenario revision:** ${doc.scenario_set_revision ?? 'not generated'}`,
    `- **Summary:** ${doc.summary}`,
    '',
    '## Coverage',
    '',
    '| Measure | Covered | Total | Percent |',
    '| --- | ---: | ---: | ---: |',
    coverageMarkdownRow('Generated', doc.coverage.generated),
    coverageMarkdownRow('Approved only', doc.coverage.approved_only),
    coverageMarkdownRow('Observed pass', doc.coverage.observed_pass),
    '',
    '## Review',
    '',
  ];
  if (doc.review) {
    lines.push(`- **Decision:** ${doc.review.decision}`, `- **Decision ID:** ${doc.review.decision_id}`, `- **Approved revision:** ${doc.review.decision === 'approve_and_execute' ? doc.review.scenario_set_revision : 'none'}`, `- **Matches current scenario revision:** ${doc.review.matches_current_revision ? 'yes' : 'no'}`, `- **Rationale:** ${doc.review.rationale}`);
  } else lines.push('Review has not been recorded.');
  lines.push('', '## Scenarios', '');
  for (const item of doc.scenarios) {
    lines.push(`### ${item.status.toUpperCase()}: ${item.scenario.title}`, '', item.scenario.description || '');
    lines.push(`- **ID / revision:** ${item.scenario.scenario_id} / ${item.scenario.revision}`);
    lines.push(`- **Requirements:** ${item.scenario.requirement_ids.join(', ')}`);
    if (item.scenario.source_refs.length) lines.push(`- **Sources:** ${item.scenario.source_refs.map(formatSourceRef).join('; ')}`);
    if (item.evidence_refs.length) lines.push(`- **Execution evidence:** ${item.evidence_refs.map(formatExecutionRef).join('; ')}`);
    lines.push('', 'Steps:', '');
    item.scenario.steps.forEach((step, index) => lines.push(`${index + 1}. ${step.keyword ? `${capitalize(step.keyword)} ` : ''}${step.instruction}`));
    lines.push('');
  }
  lines.push('## Change risks', '', availabilityMarkdown(doc.change_risks, item => `${item.category}: ${item.summary}`));
  lines.push('', '## Context omissions', '', availabilityMarkdown(doc.context_omissions, item => `${item.item_id}: ${item.reason}`));
  if (doc.context_budget) {
    lines.push('', '## Context budget', '',
      `- **Status:** ${doc.context_budget.status}`,
      `- **Batches:** ${doc.context_budget.batch_count}`,
      `- **Input tokens:** ${doc.context_budget.aggregate_input_tokens} / ${doc.context_budget.max_input_tokens_per_run} (${doc.context_budget.input_measurement_mode})`,
      `- **Reserved output tokens per batch:** ${doc.context_budget.reserved_output_tokens_per_batch}`,
      `- **Omitted / truncated / blocked:** ${doc.context_budget.omitted_optional_count} / ${doc.context_budget.truncated_optional_count} / ${doc.context_budget.blocked_mandatory_count}`,
      `- **Omission samples truncated:** ${doc.context_budget.samples_truncated ? 'yes' : 'no'}`,
    );
  }
  lines.push('', '## Unresolved questions', '', availabilityMarkdown(doc.unresolved_questions, item => `${item.question_id}: ${item.text}`));
  lines.push('', '## Execution history', '');
  if (doc.execution_attempts.length === 0) lines.push('No execution attempts are recorded.');
  for (const attempt of doc.execution_attempts) {
    lines.push(`### Attempt ${attempt.attempt_number}: ${attempt.status}`, '');
    if (attempt.summary) lines.push(attempt.summary, '');
    if (!attempt.results.length) lines.push('No scenario results were recorded.', '');
    for (const result of attempt.results) {
      lines.push(`- **${result.outcome.toUpperCase()}** ${result.scenario_id}${result.reason ? ` — ${result.reason}` : ''}`);
      for (const reference of result.evidence_refs ?? []) lines.push(`  - Evidence: ${formatExecutionRef(reference)}`);
    }
    lines.push('');
  }
  lines.push('## Source references', '');
  if (doc.source_refs.length === 0) lines.push('No source references are recorded.');
  else for (const ref of doc.source_refs) lines.push(`- ${formatSourceRef(ref)}`);
  lines.push('', '## Token usage', '');
  const tokenEntries = Object.entries(doc.token_usage).sort(([a], [b]) => compare(a, b));
  if (tokenEntries.length === 0) lines.push('No token usage was recorded.');
  else for (const [key, count] of tokenEntries) lines.push(`- ${key}: ${count}`);
  if (doc.failure) lines.push('', '## Failure', '', `Failure code: ${doc.failure.code}`);
  return `${lines.join('\n').trimEnd()}\n`;
}

function renderGherkin(doc: QaReportDocument): string {
  const lines = [`Feature: QA scenarios for ${oneLine(doc.project.project_id)}`, `  # Run ${doc.run_id}; report state ${doc.state}`];
  for (const item of doc.scenarios) {
    const safeScenario = {
      ...item.scenario,
      title: oneLine(item.scenario.title),
      description: item.scenario.description.split(/\r?\n/u).map(line => sanitizeText(line, [])).join('\n'),
      steps: item.scenario.steps.map(step => ({ ...step, instruction: oneLine(step.instruction) })),
    } as Scenario;
    const tags = (safeScenario.tags ?? []).filter(tag => /^@?[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u.test(tag));
    const rendered = renderScenario({ ...safeScenario, tags }, { feature_name: oneLine(doc.project.project_id), metadata: { tags } });
    const scenarioLines = rendered.gherkin.split('\n').slice(1);
    const scenarioIndex = scenarioLines.findIndex(line => /^\s*Scenario:/u.test(line));
    if (scenarioIndex >= 0) scenarioLines.splice(scenarioIndex, 0, `    # QA status: ${item.status}`);
    lines.push('', ...scenarioLines);
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function availabilityMarkdown<T>(value: QaReportAvailability<T>, describe: (item: T) => string): string {
  if (value.status === 'unavailable') return 'Unavailable: this data was not supplied by the reporting integration.';
  if (value.items.length === 0) return 'No items were reported.';
  return value.items.map(item => `- ${describe(item)}`).join('\n');
}

function coverageMarkdownRow(label: string, report: CoverageReport): string {
  return `| ${label} | ${report.covered_requirement_ids.length} | ${report.total_requirements} | ${report.coverage_percent}% |`;
}

function formatSourceRef(ref: SourceRef): string {
  return `${ref.source_type}:${ref.source_id}@${ref.revision}${ref.locator ? ` (${ref.locator})` : ''}`;
}

function formatExecutionRef(ref: ExecutionReference): string {
  return `${ref.kind}:${ref.reference_id}@${ref.revision} (validated by ${ref.validated_by} at ${ref.validated_at})`;
}

function reportFiles(preview: Pick<QaReportPreview, 'markdown' | 'json' | 'gherkin'>): RenderedFile[] {
  return [
    { name: 'report.md', format: 'markdown', content: preview.markdown },
    { name: 'report.json', format: 'json', content: preview.json },
    { name: 'scenarios.feature', format: 'gherkin', content: preview.gherkin },
  ];
}

function stableJson(value: unknown, indent: number): string {
  return JSON.stringify(sortKeys(value), null, indent);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort(compare).map(key => [key, sortKeys((value as Record<string, unknown>)[key])]));
  return value;
}

function safeRunSegment(runId: string): string {
  const slug = runId.replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 72) || 'run';
  return `${slug}-${createHash('sha256').update(runId).digest('hex').slice(0, 12)}`;
}

function coverageCounts(report: CoverageReport): CoverageCounts {
  return { total_requirements: report.total_requirements, covered_count: report.covered_requirement_ids.length, uncovered_count: report.uncovered_requirement_ids.length, coverage_percent: report.coverage_percent };
}

function truncateAvailability<T extends QaReportRisk | QaReportOmission | QaReportQuestion>(value: QaReportAvailability<T>): QaReportResultSection<T> {
  if (value.status === 'unavailable') return { status: 'unavailable', items: [], total_count: 0, truncated: false };
  const items = value.items.slice(0, sectionItemLimit).map(item => {
    if ('risk_id' in item) return { risk_id: item.risk_id.slice(0, 128), category: item.category.slice(0, 64), summary: item.summary.slice(0, 300) } as T;
    if ('item_id' in item) return { item_id: item.item_id.slice(0, 128), reason: item.reason.slice(0, 300) } as T;
    return { question_id: item.question_id.slice(0, 128), text: item.text.slice(0, 300), ...(item.requirement_ids ? { requirement_ids: item.requirement_ids.slice(0, 10) } : {}) } as T;
  });
  return { status: 'available', items, total_count: value.items.length, truncated: value.items.length > items.length };
}

function boundedTokenUsage(tokenUsage: Readonly<Record<string, number>>): Readonly<Record<string, number>> {
  return Object.fromEntries(Object.entries(tokenUsage).sort(([left], [right]) => compare(left, right)).slice(0, 50));
}

function boundResultView(view: QaReportResultView, maxBytes: number, offset: number, totalScenarios: number): QaReportResultView {
  let result = view;
  while (Buffer.byteLength(JSON.stringify(result), 'utf8') > maxBytes) {
    if (result.scenarios.length) {
      const scenarios = result.scenarios.slice(0, -1);
      const nextOffset = offset + scenarios.length;
      result = {
        ...result,
        scenarios,
        ...(nextOffset < totalScenarios ? { next_cursor: encodeCursor(result.run_id, nextOffset) } : { next_cursor: undefined }),
      };
    }
    else if (result.sections.unresolved_questions.status === 'available' && result.sections.unresolved_questions.items.length) result = { ...result, sections: { ...result.sections, unresolved_questions: { ...result.sections.unresolved_questions, items: result.sections.unresolved_questions.items.slice(0, -1), truncated: true } } };
    else if (result.sections.context_omissions.status === 'available' && result.sections.context_omissions.items.length) result = { ...result, sections: { ...result.sections, context_omissions: { ...result.sections.context_omissions, items: result.sections.context_omissions.items.slice(0, -1), truncated: true } } };
    else if (result.sections.change_risks.status === 'available' && result.sections.change_risks.items.length) result = { ...result, sections: { ...result.sections, change_risks: { ...result.sections.change_risks, items: result.sections.change_risks.items.slice(0, -1), truncated: true } } };
    else if (result.context_budget?.samples.length) result = { ...result, context_budget: { ...result.context_budget, samples: result.context_budget.samples.slice(0, -1), samples_truncated: true } };
    else throw new QaReportError('capacity_exceeded', 'QA report result view exceeds the configured response byte limit.');
  }
  return result;
}

function encodeCursor(runId: string, offset: number): string {
  return Buffer.from(`${runId}\0${offset}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined, runId: string): number {
  if (cursor === undefined) return 0;
  if (!/^[A-Za-z0-9_-]{1,256}$/u.test(cursor)) throw new QaReportError('invalid_cursor', 'QA report result cursor is invalid.');
  let decoded: string;
  try { decoded = Buffer.from(cursor, 'base64url').toString('utf8'); } catch { throw new QaReportError('invalid_cursor', 'QA report result cursor is invalid.'); }
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== cursor) throw new QaReportError('invalid_cursor', 'QA report result cursor is invalid.');
  const split = decoded.lastIndexOf('\0');
  const offsetText = decoded.slice(split + 1);
  if (split < 1 || decoded.slice(0, split) !== runId || !/^(0|[1-9][0-9]*)$/u.test(offsetText)) throw new QaReportError('invalid_cursor', 'QA report result cursor does not match this run.');
  const parsedOffset = Number(offsetText);
  if (!Number.isSafeInteger(parsedOffset)) throw new QaReportError('invalid_cursor', 'QA report result cursor does not match this run.');
  return parsedOffset;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function capitalize(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
