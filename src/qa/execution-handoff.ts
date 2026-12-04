import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  ExecutionHandoffManifestSchema,
  ExecutionReferenceSchema,
  validateExecutionHandoff,
  type ExecutionHandoffManifest,
  type ExecutionReference,
  type QaExecutionSummary,
  type QaFailure,
  type QaPortResult,
  type QaProjectIdentity,
  type Scenario,
} from './contracts/index.js';
import { qaConfigSchema, requireQaExecutionEnvironment, type QaConfig, type QaExecutionEnvironment } from '../config/qa.js';
import type { Store } from '../memory/store.js';
import type { QaExecutionResultInput, QaPersistence } from './persistence.js';

export const UMB_UI_TESTING_SKILL = 'umb-ui-testing' as const;
export const QA_EXECUTION_MAX_PAGE_SIZE = 25;

const reasonCodes = [
  'unsupported_by_browser', 'unmapped_target', 'missing_assertion', 'missing_evidence',
  'execution_failed', 'lease_conflict', 'skill_unavailable', 'high_risk_denied', 'cancelled', 'host_result_missing',
] as const;
export const QaExecutionReasonCodeSchema = z.enum(reasonCodes);
export type QaExecutionReasonCode = z.infer<typeof QaExecutionReasonCodeSchema>;

const assertionObservationSchema = z.object({
  execution_id: z.string().min(1).max(128),
  step_id: z.string().min(1).max(128),
  status: z.enum(['PASS', 'FAIL']),
  run_id: z.string().min(1).max(128),
  assertion_id: z.string().min(1).max(128),
  evidence_id: z.string().min(1).max(128),
}).strict();
export type QaExecutionAssertionObservation = z.infer<typeof assertionObservationSchema>;

const scenarioExecutionReportSchema = z.object({
  scenario_id: z.string().min(1).max(128),
  outcome: z.enum(['passed', 'failed', 'blocked', 'not_run']),
  assertions: z.array(assertionObservationSchema).max(100),
  reason_code: QaExecutionReasonCodeSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.outcome === 'blocked' || value.outcome === 'not_run') && !value.reason_code) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason_code'], message: 'Blocked and not-run outcomes require a reason code' });
  }
});
export type QaScenarioExecutionReport = z.infer<typeof scenarioExecutionReportSchema>;

export type QaExecutionScenario = {
  scenario_id: string;
  revision: number;
  content_hash: string;
  title: string;
  description: string;
  requirement_ids: readonly string[];
  source_refs: Scenario['source_refs'];
  steps: Scenario['steps'];
  tags?: readonly string[];
  test_type?: Scenario['test_type'];
  evidence_ids?: readonly string[];
  assumptions?: readonly string[];
  setup_needs?: readonly string[];
  cleanup_needs?: readonly string[];
  expected_assertions: readonly { step_id: string; instruction: string }[];
};

export type QaExecutionExcludedScenario = {
  scenario_id: string;
  revision: number;
  title: string;
  reason: 'not_approved';
};

export type QaExecutionPage = {
  contract_version: 1;
  run_id: string;
  project: QaProjectIdentity;
  target: QaExecutionEnvironment;
  scenario_set_revision: string;
} & (
  | { kind: 'approved_scenarios'; scenarios: readonly QaExecutionScenario[] }
  | { kind: 'excluded_scenarios'; scenarios: readonly QaExecutionExcludedScenario[] }
);

export type QaExecutionRuntimePolicy = {
  project: { id: string; base_url: string };
  browser: { allowed_origins: readonly string[] };
  qa?: QaConfig;
};

export type QaExecutionEvidenceInput = {
  project: QaProjectIdentity;
  run_id: string;
  execution_id: string;
  attempt_started_at: string;
  session_id: string;
  scenario_id: string;
  step_id: string;
  observation: QaExecutionAssertionObservation;
};

export interface QaExecutionEvidenceVerifier {
  verify(input: QaExecutionEvidenceInput): Promise<readonly ExecutionReference[]> | readonly ExecutionReference[];
}

export interface QaExecutionLeasePort {
  /** The implementation uses existing UMB coordination tools and releases its lease in `finally`. */
  withLease<T>(input: {
    project: QaProjectIdentity;
    run_id: string;
    execution_id: string;
    session_id: string;
    target: QaExecutionEnvironment;
    scenarios: readonly QaExecutionScenario[];
    signal: AbortSignal;
  }, action: () => Promise<T>): Promise<T>;
}

export interface QaExistingTestingSkillPort {
  /** Activates the installed skill and returns one result per scenario as it completes. */
  activate(input: {
    skill: typeof UMB_UI_TESTING_SKILL;
    project: QaProjectIdentity;
    run_id: string;
    execution_id: string;
    session_id: string;
    target: QaExecutionEnvironment;
    pages: AsyncIterable<QaExecutionPage>;
    signal: AbortSignal;
  }): Promise<AsyncIterable<QaScenarioExecutionReport>>;
}

export type QaExecutionPersistencePort = Pick<QaPersistence,
  'getRun' | 'listValidatedReferences' | 'claimExecution' | 'finishExecution'>;

export type QaExecutionRecordInput = {
  project: QaProjectIdentity;
  run_id: string;
  execution_id: string;
  request_id: string;
  scenario_id: string;
  outcome: QaExecutionResultInput['outcome'];
  evidence_refs: readonly ExecutionReference[];
  reason?: string;
};

export interface QaExecutionRecordPort {
  /** QA-18 wires this to qa_execution_record; standalone tests use the persistence adapter below. */
  record(input: QaExecutionRecordInput): Promise<void> | void;
}

export type QaExecutionRecordPersistencePort = Pick<QaPersistence, 'recordValidatedReference' | 'recordExecutionResult'>;

/** Local QA-03 adapter for the future QA-18 qa_execution_record tool. */
export class QaPersistenceExecutionRecordAdapter implements QaExecutionRecordPort {
  constructor(private readonly persistence: QaExecutionRecordPersistencePort, private readonly ownerId: string) {}

  record(input: QaExecutionRecordInput): void {
    const references = input.evidence_refs.map(reference => ExecutionReferenceSchema.parse(reference) as ExecutionReference);
    for (const reference of references) this.persistence.recordValidatedReference(input.project, input.run_id, reference);
    this.persistence.recordExecutionResult(input.project, input.run_id, input.execution_id, this.ownerId, {
      request_id: input.request_id,
      scenario_id: input.scenario_id,
      outcome: input.outcome,
      evidence_refs: references,
      ...(input.reason ? { reason: input.reason } : {}),
    });
  }
}

export type QaExecutionBridgeErrorCode = 'skill_unavailable' | 'lease_conflict';

/** Only errors that are known to occur before browser actions may use this type. */
export class QaExecutionAdmissionError extends Error {
  constructor(readonly code: QaExecutionBridgeErrorCode, message: string) {
    super(message);
    this.name = 'QaExecutionAdmissionError';
  }
}

export type QaExecutionHandoffBridgeOptions = {
  persistence: QaExecutionPersistencePort;
  records: QaExecutionRecordPort;
  policy: QaExecutionRuntimePolicy;
  evidence: QaExecutionEvidenceVerifier;
  leases: QaExecutionLeasePort;
  host: QaExistingTestingSkillPort;
  owner_id?: string;
};

class BridgeFault extends Error {
  constructor(readonly code: QaFailure['code'], readonly safeMessage: string) {
    super(safeMessage);
    this.name = 'BridgeFault';
  }
}

const reasonMessages: Record<QaExecutionReasonCode, string> = {
  unsupported_by_browser: 'This scenario is not supported by browser execution.',
  unmapped_target: 'No safe UMB target or workflow mapping was found.',
  missing_assertion: 'The scenario did not produce every expected assertion.',
  missing_evidence: 'The assertion did not include verifiable run and evidence references.',
  execution_failed: 'The scenario execution failed.',
  lease_conflict: 'A conflicting UMB coordination lease prevented execution.',
  skill_unavailable: 'The existing UMB testing skill is unavailable.',
  high_risk_denied: 'UMB denied a high-risk action because its approval gate was not satisfied.',
  cancelled: 'Execution was cancelled before this scenario completed.',
  host_result_missing: 'The host did not return a result for this approved scenario.',
};

function portFailure(code: QaFailure['code'], message: string, retryable = false): QaPortResult<never> {
  return { ok: false, error: { code, message, retryable, provider: 'execution' } };
}

function scopeKey(project: QaProjectIdentity, runId: string): string {
  return `${project.project_id}\u0000${project.environment_id}\u0000${runId}`;
}

function toHandoffScenario(scenario: Scenario): QaExecutionScenario {
  return {
    scenario_id: scenario.scenario_id,
    revision: scenario.revision,
    content_hash: scenario.content_hash,
    title: scenario.title,
    description: scenario.description,
    requirement_ids: scenario.requirement_ids,
    source_refs: scenario.source_refs,
    steps: scenario.steps,
    ...(scenario.tags ? { tags: scenario.tags } : {}),
    ...(scenario.test_type ? { test_type: scenario.test_type } : {}),
    ...(scenario.evidence_ids ? { evidence_ids: scenario.evidence_ids } : {}),
    ...(scenario.assumptions ? { assumptions: scenario.assumptions } : {}),
    ...(scenario.setup_needs ? { setup_needs: scenario.setup_needs } : {}),
    ...(scenario.cleanup_needs ? { cleanup_needs: scenario.cleanup_needs } : {}),
    expected_assertions: scenario.steps
      .filter(step => step.keyword === 'then')
      .map(step => ({ step_id: step.step_id, instruction: step.instruction })),
  };
}

function pageBytes(page: QaExecutionPage): number {
  return Buffer.byteLength(JSON.stringify(page), 'utf8');
}

function makePages(input: {
  manifest: ExecutionHandoffManifest;
  scenarios: readonly Scenario[];
  target: QaExecutionEnvironment;
  pageSize: number;
  maxPageBytes: number;
}): { pages: QaExecutionPage[]; scenarios: QaExecutionScenario[]; excluded: QaExecutionExcludedScenario[] } {
  const selected = new Set(input.manifest.decision.selected_scenario_ids);
  const currentById = new Map(input.scenarios.map(scenario => [scenario.scenario_id, scenario]));
  const approved = input.manifest.decision.selected_scenario_ids.map(id => {
    const scenario = currentById.get(id);
    if (!scenario) throw new BridgeFault('invalid_scenario', 'An approved scenario is no longer available.');
    return toHandoffScenario(scenario);
  });
  const excluded = input.scenarios.filter(scenario => !selected.has(scenario.scenario_id)).map(scenario => ({
    scenario_id: scenario.scenario_id,
    revision: scenario.revision,
    title: scenario.title,
    reason: 'not_approved' as const,
  }));
  const base = {
    contract_version: 1 as const,
    run_id: input.manifest.run_id,
    project: input.manifest.project,
    target: input.target,
    scenario_set_revision: input.manifest.scenario_set_revision,
  };
  const pages: QaExecutionPage[] = [];
  const appendPages = <T extends QaExecutionScenario | QaExecutionExcludedScenario>(kind: 'approved_scenarios' | 'excluded_scenarios', items: readonly T[]) => {
    let group: T[] = [];
    const emit = () => {
      if (!group.length) return;
      const page = { ...base, kind, scenarios: group } as QaExecutionPage;
      if (pageBytes(page) > input.maxPageBytes) throw new BridgeFault('capacity_exceeded', 'A scenario handoff page exceeds the configured response limit.');
      pages.push(page);
      group = [];
    };
    for (const item of items) {
      const candidate = [...group, item];
      const page = { ...base, kind, scenarios: candidate } as QaExecutionPage;
      if (candidate.length > input.pageSize || pageBytes(page) > input.maxPageBytes) {
        emit();
        const single = { ...base, kind, scenarios: [item] } as QaExecutionPage;
        if (pageBytes(single) > input.maxPageBytes) throw new BridgeFault('capacity_exceeded', 'A scenario is too large for the configured handoff page.');
        group = [item];
      } else {
        group = candidate;
      }
    }
    emit();
  };
  appendPages('approved_scenarios', approved);
  appendPages('excluded_scenarios', excluded);
  return { pages, scenarios: approved, excluded };
}

async function* iteratePages(pages: readonly QaExecutionPage[], signal: AbortSignal): AsyncGenerator<QaExecutionPage> {
  for (const page of pages) {
    if (signal.aborted) return;
    yield page;
  }
}

function validatePolicy(policy: QaExecutionRuntimePolicy, manifest: ExecutionHandoffManifest): QaExecutionEnvironment {
  if (!policy.qa) throw new BridgeFault('provider_unavailable', 'QA execution is disabled for this project.');
  let qa: QaConfig;
  try {
    qa = qaConfigSchema.parse(policy.qa) as QaConfig;
  } catch {
    throw new BridgeFault('invalid_request', 'QA execution configuration is invalid.');
  }
  if (policy.project.id !== manifest.project.project_id) {
    throw new BridgeFault('environment_mismatch', 'The approved handoff does not match the selected UMB project.');
  }
  let target: QaExecutionEnvironment;
  try {
    target = requireQaExecutionEnvironment(qa, manifest.target.environment_id);
  } catch {
    throw new BridgeFault('environment_mismatch', 'The approved target environment is not configured for QA execution.');
  }
  let targetOrigin: string;
  try {
    targetOrigin = new URL(target.base_url).origin;
    const allowed = new Set([new URL(policy.project.base_url).origin, ...policy.browser.allowed_origins.map(origin => new URL(origin).origin)]);
    if (!allowed.has(targetOrigin)) throw new Error('not allowed');
  } catch {
    throw new BridgeFault('environment_mismatch', 'The approved target origin is not allowlisted for browser execution.');
  }
  return target;
}

function statusSummary(counts: Record<QaScenarioExecutionReport['outcome'], number>): string {
  return `Execution recorded ${counts.passed} passed, ${counts.failed} failed, ${counts.blocked} blocked, and ${counts.not_run} not-run scenarios.`;
}

function summarizeOutcome(outcomes: readonly QaScenarioExecutionReport['outcome'][], cancelled: boolean): QaExecutionSummary['status'] {
  if (cancelled) return 'cancelled';
  if (outcomes.length === 0 || outcomes.every(outcome => outcome === 'blocked' || outcome === 'not_run')) return 'blocked';
  if (outcomes.every(outcome => outcome === 'passed' || outcome === 'failed')) return 'completed';
  return 'partial';
}

/**
 * Verifies assertion references against the selected UMB Store and converts them to QA-01 references.
 * The Store must be opened for the same UMB project and environment as the QA execution target.
 */
export class UmbQaExecutionEvidenceVerifier implements QaExecutionEvidenceVerifier {
  constructor(private readonly store: Store, private readonly clock: () => Date = () => new Date()) {}

  verify(input: QaExecutionEvidenceInput): readonly ExecutionReference[] {
    if (this.store.projectId !== input.project.project_id || this.store.memoryEnvironment !== input.project.environment_id) {
      throw new BridgeFault('environment_mismatch', 'Browser evidence belongs to a different UMB project or environment.');
    }
    if (input.observation.execution_id !== input.execution_id) {
      throw new BridgeFault('invalid_reference', 'Browser evidence belongs to a different QA execution attempt.');
    }
    const report = this.store.getRunReport(input.observation.run_id) as {
      run?: { id: string; project_id: string; memory_environment: string; session_id: string; status: string; created_at: string; finished_at: string };
      evidence?: Array<{ id: string; kind: string; outcome: string }>;
    } | null;
    const run = report?.run;
    const expectedOutcome = input.observation.status === 'PASS' ? 'passed' : 'failed';
    if (!run || !report?.evidence || run.project_id !== input.project.project_id || run.memory_environment !== input.project.environment_id
      || run.session_id !== input.session_id || Date.parse(run.created_at) < Date.parse(input.attempt_started_at)) {
      throw new BridgeFault('invalid_reference', 'Browser run is not part of this project, environment, session, and execution attempt.');
    }
    const evidence = report.evidence.find(item => item.id === input.observation.evidence_id);
    if (!evidence || evidence.kind !== 'assertion' || evidence.outcome !== expectedOutcome || input.observation.assertion_id !== evidence.id
      || run.id !== input.observation.run_id || run.status !== expectedOutcome) {
      throw new BridgeFault('invalid_reference', 'Browser assertion and evidence do not match the reported result.');
    }
    const revision = `${run.created_at}:${evidence.id}`;
    const validatedAt = this.clock().toISOString();
    const validatedBy = 'umb-ui-testing';
    return [
      { kind: 'run', reference_id: run.id, project: input.project, revision, validated_at: validatedAt, validated_by: validatedBy },
      { kind: 'assertion', reference_id: evidence.id, project: input.project, revision, validated_at: validatedAt, validated_by: validatedBy },
      { kind: 'evidence', reference_id: evidence.id, project: input.project, revision, validated_at: validatedAt, validated_by: validatedBy },
    ].map(reference => ExecutionReferenceSchema.parse(reference) as ExecutionReference);
  }
}

/** Coordinates an approved host handoff; browser actions remain inside the existing UMB testing skill. */
export class QaExecutionHandoffBridge {
  readonly #persistence: QaExecutionPersistencePort;
  readonly #records: QaExecutionRecordPort;
  readonly #policy: QaExecutionRuntimePolicy;
  readonly #evidence: QaExecutionEvidenceVerifier;
  readonly #leases: QaExecutionLeasePort;
  readonly #host: QaExistingTestingSkillPort;
  readonly #ownerId: string;
  readonly #active = new Map<string, { execution_id: string; controller: AbortController }>();

  constructor(options: QaExecutionHandoffBridgeOptions) {
    this.#persistence = options.persistence;
    this.#records = options.records;
    this.#policy = options.policy;
    this.#evidence = options.evidence;
    this.#leases = options.leases;
    this.#host = options.host;
    this.#ownerId = options.owner_id ?? 'qa-execution-bridge';
  }

  async execute(manifestInput: unknown, sessionId: string): Promise<QaPortResult<QaExecutionSummary>> {
    let manifest: ExecutionHandoffManifest;
    try {
      manifest = ExecutionHandoffManifestSchema.parse(manifestInput) as ExecutionHandoffManifest;
    } catch {
      return portFailure('invalid_request', 'The execution handoff does not match QA contract v1.');
    }
    if (!sessionId || sessionId.length > 128) return portFailure('invalid_request', 'An active UMB session is required for browser execution.');

    let target: QaExecutionEnvironment;
    let run: ReturnType<QaExecutionPersistencePort['getRun']>;
    let knownReferences: ExecutionReference[];
    try {
      target = validatePolicy(this.#policy, manifest);
      run = this.#persistence.getRun(manifest.project, manifest.run_id);
      knownReferences = this.#persistence.listValidatedReferences(manifest.project, manifest.run_id);
      validateExecutionHandoff(manifest, {
        project: run.project,
        generation_run_id: run.run_id,
        scenario_set_revision: run.scenario_set_revision ?? '',
        scenarios: run.scenarios,
        known_references: knownReferences,
      });
    } catch (error) {
      return this.#failureFor(error);
    }

    let prepared: ReturnType<typeof makePages>;
    try {
      const qa = qaConfigSchema.parse(this.#policy.qa) as QaConfig;
      prepared = makePages({
        manifest,
        scenarios: run.scenarios,
        target,
        pageSize: Math.min(QA_EXECUTION_MAX_PAGE_SIZE, qa.limits.max_result_page_size),
        maxPageBytes: qa.limits.max_result_page_bytes,
      });
    } catch (error) {
      return this.#failureFor(error);
    }

    let claim: ReturnType<QaExecutionPersistencePort['claimExecution']>;
    try {
      claim = this.#persistence.claimExecution(manifest.project, manifest.run_id, manifest, this.#ownerId);
    } catch (error) {
      return this.#failureFor(error);
    }
    if (!claim.created) return portFailure('conflict', 'This execution handoff already has an attempt; browser actions will not be replayed.');

    const controller = new AbortController();
    const key = scopeKey(manifest.project, manifest.run_id);
    const active = { execution_id: claim.attempt_id, controller };
    this.#active.set(key, active);
    const outcomes = new Map<string, QaScenarioExecutionReport['outcome']>();
    let assertionCount = 0;
    let passedAssertionCount = 0;
    const selected = new Map(prepared.scenarios.map(scenario => [scenario.scenario_id, scenario]));

    const record = async (report: QaScenarioExecutionReport): Promise<void> => {
      const scenario = selected.get(report.scenario_id);
      if (!scenario) throw new BridgeFault('invalid_scenario', 'The host reported a scenario outside the approved selection.');
      if (outcomes.has(report.scenario_id)) throw new BridgeFault('conflict', 'The host reported an approved scenario more than once.');
      const expected = new Map(scenario.expected_assertions.map(assertion => [assertion.step_id, assertion]));
      const seenSteps = new Set<string>();
      const verifiedReferences: ExecutionReference[] = [];
      let hasFailedAssertion = false;
      for (const observation of report.assertions) {
        if (observation.execution_id !== claim.attempt_id) throw new BridgeFault('invalid_reference', 'Assertion belongs to a different QA execution attempt.');
        if (!expected.has(observation.step_id) || seenSteps.has(observation.step_id)) throw new BridgeFault('invalid_reference', 'Assertion does not match one expected BDD assertion.');
        seenSteps.add(observation.step_id);
        const references = await this.#evidence.verify({
          project: manifest.project,
          run_id: manifest.run_id,
          execution_id: claim.attempt_id,
          attempt_started_at: claim.started_at,
          session_id: sessionId,
          scenario_id: scenario.scenario_id,
          step_id: observation.step_id,
          observation,
        });
        const parsed = references.map(reference => ExecutionReferenceSchema.parse(reference) as ExecutionReference);
        if (parsed.some(reference => reference.project.project_id !== manifest.project.project_id || reference.project.environment_id !== manifest.project.environment_id)) {
          throw new BridgeFault('environment_mismatch', 'Assertion evidence belongs to a different project or environment.');
        }
        if (parsed.length !== 3 || new Set(parsed.map(reference => reference.kind)).size !== 3) {
          throw new BridgeFault('invalid_reference', 'Assertion evidence must contain exactly one run, assertion, and evidence reference.');
        }
        for (const kind of ['run', 'assertion', 'evidence'] as const) {
          const reference = parsed.find(candidate => candidate.kind === kind);
          const expectedId = kind === 'run' ? observation.run_id : kind === 'assertion' ? observation.assertion_id : observation.evidence_id;
          if (!reference || reference.reference_id !== expectedId) throw new BridgeFault('invalid_reference', 'Assertion evidence is missing a matching run, assertion, or evidence reference.');
        }
        for (const reference of parsed) {
          verifiedReferences.push(reference);
        }
        assertionCount += 1;
        if (observation.status === 'PASS') passedAssertionCount += 1;
        else hasFailedAssertion = true;
      }

      let outcome = report.outcome;
      let reasonCode = report.reason_code;
      if (report.outcome === 'passed') {
        if (scenario.expected_assertions.length === 0 || scenario.expected_assertions.some(assertion => !seenSteps.has(assertion.step_id))) {
          outcome = 'blocked';
          reasonCode = 'missing_assertion';
        } else if (hasFailedAssertion) {
          outcome = 'failed';
          reasonCode = 'execution_failed';
        }
      }
      if (outcome === 'failed' && !reasonCode) reasonCode = 'execution_failed';
      if ((outcome === 'blocked' || outcome === 'not_run') && !reasonCode) reasonCode = 'host_result_missing';
      const recordInput: QaExecutionRecordInput = {
        project: manifest.project,
        run_id: manifest.run_id,
        execution_id: claim.attempt_id,
        request_id: `${claim.attempt_id}:${scenario.scenario_id}`,
        scenario_id: scenario.scenario_id,
        outcome,
        evidence_refs: verifiedReferences,
        ...(reasonCode ? { reason: reasonMessages[reasonCode] } : {}),
      };
      await this.#records.record(recordInput);
      outcomes.set(scenario.scenario_id, outcome);
    };

    const recordNotRun = async (scenario: QaExecutionScenario, reason: QaExecutionReasonCode): Promise<void> => {
      await record({ scenario_id: scenario.scenario_id, outcome: 'not_run', assertions: [], reason_code: reason });
    };

    try {
      await this.#leases.withLease({
        project: manifest.project,
        run_id: manifest.run_id,
        execution_id: claim.attempt_id,
        session_id: sessionId,
        target,
        scenarios: prepared.scenarios,
        signal: controller.signal,
      }, async () => {
        if (controller.signal.aborted) return;
        const reports = await this.#host.activate({
          skill: UMB_UI_TESTING_SKILL,
          project: manifest.project,
          run_id: manifest.run_id,
          execution_id: claim.attempt_id,
          session_id: sessionId,
          target,
          pages: iteratePages(prepared.pages, controller.signal),
          signal: controller.signal,
        });
        for await (const reportInput of reports) {
          if (controller.signal.aborted) break;
          const report = scenarioExecutionReportSchema.parse(reportInput) as QaScenarioExecutionReport;
          await record(report);
        }
      });
    } catch (error) {
      if (error instanceof QaExecutionAdmissionError) {
        const reason: QaExecutionReasonCode = error.code === 'skill_unavailable' ? 'skill_unavailable' : 'lease_conflict';
        try {
          for (const scenario of prepared.scenarios) if (!outcomes.has(scenario.scenario_id)) await recordNotRun(scenario, reason);
          const summary = statusSummary(countOutcomes(outcomes));
          this.#persistence.finishExecution(manifest.project, manifest.run_id, claim.attempt_id, this.#ownerId, 'blocked', summary);
          return { ok: true, value: { status: 'blocked', summary, assertion_count: assertionCount, passed_assertion_count: passedAssertionCount } };
        } catch (recordError) {
          return this.#failureFor(recordError);
        }
      }
      if (controller.signal.aborted) {
        try {
          for (const scenario of prepared.scenarios) if (!outcomes.has(scenario.scenario_id)) await recordNotRun(scenario, 'cancelled');
          const counts = countOutcomes(outcomes);
          const summary = statusSummary(counts);
          this.#persistence.finishExecution(manifest.project, manifest.run_id, claim.attempt_id, this.#ownerId, 'cancelled', summary);
          return { ok: true, value: { status: 'cancelled', summary, assertion_count: assertionCount, passed_assertion_count: passedAssertionCount } };
        } catch (recordError) {
          return this.#failureFor(recordError);
        }
      }
      // The host may have performed a browser action before the failure. Leave the claim active so
      // restart recovery marks it interrupted and requires an explicit reconciliation decision.
      return this.#failureFor(error);
    } finally {
      if (this.#active.get(key) === active) this.#active.delete(key);
    }

    try {
      for (const scenario of prepared.scenarios) if (!outcomes.has(scenario.scenario_id)) await recordNotRun(scenario, controller.signal.aborted ? 'cancelled' : 'host_result_missing');
      const counts = countOutcomes(outcomes);
      const status = summarizeOutcome([...outcomes.values()], controller.signal.aborted);
      const summary = statusSummary(counts);
      this.#persistence.finishExecution(manifest.project, manifest.run_id, claim.attempt_id, this.#ownerId, status, summary);
      return { ok: true, value: { status, summary, assertion_count: assertionCount, passed_assertion_count: passedAssertionCount } };
    } catch (error) {
      return this.#failureFor(error);
    }
  }

  cancel(input: { project: QaProjectIdentity; run_id: string; execution_id: string }): boolean {
    const active = this.#active.get(scopeKey(input.project, input.run_id));
    if (!active || active.execution_id !== input.execution_id) return false;
    active.controller.abort();
    return true;
  }

  #failureFor(error: unknown): QaPortResult<never> {
    if (error instanceof BridgeFault) return portFailure(error.code, error.safeMessage);
    if (error instanceof QaExecutionAdmissionError) return portFailure('provider_unavailable', error.code === 'skill_unavailable' ? reasonMessages.skill_unavailable : reasonMessages.lease_conflict);
    if (error && typeof error === 'object' && 'code' in error) {
      const code = (error as { code?: unknown }).code;
      const messages: Record<string, { code: QaFailure['code']; message: string }> = {
        not_found: { code: 'not_found', message: 'The QA run or execution attempt was not found.' },
        invalid_state: { code: 'conflict', message: 'The QA run is not ready for execution.' },
        stale_revision: { code: 'stale_revision', message: 'The approved scenario revision is stale.' },
        environment_mismatch: { code: 'environment_mismatch', message: 'The QA project or environment does not match the handoff.' },
        invalid_reference: { code: 'invalid_reference', message: 'The execution contains an unvalidated reference.' },
        invalid_scenario: { code: 'invalid_scenario', message: 'The execution references an unapproved scenario.' },
        execution_reconciliation_required: { code: 'conflict', message: 'Interrupted execution requires explicit reconciliation before retry.' },
        active_owner_conflict: { code: 'conflict', message: 'Another QA execution attempt is active.' },
        conflict: { code: 'conflict', message: 'The QA execution request conflicts with an existing attempt.' },
        capacity_exceeded: { code: 'capacity_exceeded', message: 'The execution handoff exceeds configured limits.' },
      };
      const mapped = typeof code === 'string' ? messages[code] : undefined;
      if (mapped) return portFailure(mapped.code, mapped.message);
    }
    return portFailure('execution_failed', 'QA execution could not be completed. The attempt will not be replayed automatically.');
  }
}

function emptyOutcomeCounts(): Record<QaScenarioExecutionReport['outcome'], number> {
  return { passed: 0, failed: 0, blocked: 0, not_run: 0 };
}

function countOutcomes(outcomes: ReadonlyMap<string, QaScenarioExecutionReport['outcome']>): Record<QaScenarioExecutionReport['outcome'], number> {
  const counts = emptyOutcomeCounts();
  for (const outcome of outcomes.values()) counts[outcome] += 1;
  return counts;
}

