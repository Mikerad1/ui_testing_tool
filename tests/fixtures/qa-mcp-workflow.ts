import { randomUUID } from 'node:crypto';
import type {
  ExecutionReference,
  McpQaCancelRequest,
  McpQaCancelResponse,
  McpQaExecutionRecordRequest,
  McpQaExecutionRecordResponse,
  McpQaExecutionStartRequest,
  McpQaExecutionStartResponse,
  McpQaResultRequest,
  McpQaResultResponse,
  McpQaReviewRequest,
  McpQaReviewResponse,
  McpQaStartRequest,
  McpQaStartResponse,
  McpQaStatusRequest,
  McpQaStatusResponse,
  QaProjectIdentity,
  Scenario,
} from '../../src/qa/contracts/index.js';
import { QaMcpError, type QaMcpOperationContext, type QaMcpWorkflowPort } from '../../src/qa/mcp.js';
import { qaContractFixtures } from './qa-contracts.js';

const now = '2026-12-03T12:10:00.000Z';
const baseReference = qaContractFixtures.ExecutionReferenceSchema.valid as ExecutionReference;
const baseScenario = qaContractFixtures.ScenarioSchema.valid as Scenario;

type FakeRun = {
  project: QaProjectIdentity;
  run_id: string;
  issue_key: string;
  scenario_set_revision: string;
  lifecycle: McpQaStartResponse['lifecycle'];
  scenarios: Scenario[];
  decision?: McpQaReviewRequest['decision'];
  approved_scenario_ids: string[];
  execution_id?: string;
  execution_request_id?: string;
  results: Map<string, { request_id: string; outcome: 'passed'|'failed'|'blocked'|'not_run' }>;
  cancel_requested: boolean;
};

function sameProject(left: QaProjectIdentity, right: QaProjectIdentity): boolean {
  return left.project_id === right.project_id && left.environment_id === right.environment_id;
}

function stable(value: unknown): string { return JSON.stringify(value); }

/** In-memory server-side workflow fixture for QA-18 transport tests. */
export class FakeQaMcpWorkflowPort implements QaMcpWorkflowPort {
  readonly calls = { start: 0, status: 0, result: 0, cancel: 0, review: 0, executionStart: 0, executionRecord: 0 };
  readonly runs = new Map<string, FakeRun>();
  readonly #startKeys = new Map<string, { hash: string; run_id: string }>();
  readonly #reviewKeys = new Map<string, { hash: string; response: McpQaReviewResponse }>();
  readonly #cancelKeys = new Map<string, { hash: string; response: McpQaCancelResponse }>();
  readonly #executionKeys = new Map<string, { hash: string; execution_id: string }>();
  readonly #recordKeys = new Map<string, { hash: string; response: McpQaExecutionRecordResponse }>();
  readonly #cursors = new Map<string, { project: QaProjectIdentity; run_id: string; section: string; offset: number }>();
  readonly #scenarioSet: Scenario[];
  readonly #finalizeOnComplete: boolean;
  readonly validEvidenceReference: ExecutionReference;
  #nextRun = 0;

  constructor(readonly project: QaProjectIdentity, scenarios: readonly Scenario[] = [baseScenario], options: { finalizeOnComplete?: boolean } = {}) {
    this.#finalizeOnComplete = options.finalizeOnComplete ?? false;
    this.#scenarioSet = scenarios.map(item => ({ ...structuredClone(item), project: structuredClone(project) }) as Scenario);
    this.validEvidenceReference = { ...structuredClone(baseReference), project: structuredClone(project) };
  }

  #run(request: { project: QaProjectIdentity; run_id: string }): FakeRun {
    if (!sameProject(this.project, request.project)) throw new QaMcpError('environment_mismatch', 'Run belongs to a different project or environment.');
    const run = this.runs.get(request.run_id);
    if (!run) throw new QaMcpError('not_found', 'QA run was not found in this project and environment.');
    return run;
  }

  #lifecycle(run: FakeRun): FakeRun['lifecycle'] { return run.lifecycle; }

  #newCursor(run: FakeRun, section: string, offset: number): string {
    const cursor = `opaque-${randomUUID()}`;
    this.#cursors.set(cursor, { project: run.project, run_id: run.run_id, section, offset });
    return cursor;
  }

  async start(request: McpQaStartRequest, _context: QaMcpOperationContext): Promise<McpQaStartResponse> {
    this.calls.start += 1;
    if (!sameProject(this.project, request.project)) throw new QaMcpError('environment_mismatch', 'Selected project does not match this QA provider.');
    const key = request.request_id ? `${request.project.project_id}:${request.project.environment_id}:${request.request_id}` : undefined;
    const hash = stable({ project: request.project, issue_key: request.issue_key, issue_keys: request.issue_keys, azure_devops_work_item_id: request.azure_devops_work_item_id });
    if (key) {
      const existing = this.#startKeys.get(key);
      if (existing) {
        if (existing.hash !== hash) throw new QaMcpError('conflict', 'QA start request ID was reused with different input.');
        const run = this.runs.get(existing.run_id)!;
        return { contract_version: 1, project: run.project, run_id: run.run_id, lifecycle: this.#lifecycle(run), created: false, summary: 'Existing QA run returned.' };
      }
    }
    const runId = `qa-run-${++this.#nextRun}`;
    const run: FakeRun = {
      project: structuredClone(request.project), run_id: runId, issue_key: request.issue_key ?? request.issue_keys![0]!, scenario_set_revision: 'set:1',
      lifecycle: { status: 'generating', generation_status: 'generating', execution_status: 'not_started' },
      scenarios: this.#scenarioSet.map(item => structuredClone(item) as Scenario), approved_scenario_ids: [],
      results: new Map(), cancel_requested: false,
    };
    this.runs.set(runId, run);
    if (key) this.#startKeys.set(key, { hash, run_id: runId });
    return { contract_version: 1, project: run.project, run_id: runId, lifecycle: run.lifecycle, created: true, summary: 'QA run accepted for asynchronous generation.' };
  }

  /** Advance a fixture run without coupling that progress to status/result reads. */
  finishGeneration(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) throw new Error('unknown fixture run');
    if (run.lifecycle.generation_status === 'generating' || run.lifecycle.generation_status === 'revising') {
      if(run.lifecycle.generation_status==='revising'){
        const revision=Number(run.scenario_set_revision.split(':')[1]??1)+1;
        run.scenario_set_revision=`set:${revision}`;
        run.scenarios=run.scenarios.map((item,index)=>({...item,revision:item.revision+1,content_hash:(String.fromCharCode(97+revision%26)).repeat(64),title:index===0?`${item.title} (revised)`:item.title}));
      }
      run.lifecycle = { status: 'awaiting_review', generation_status: 'awaiting_review', execution_status: 'not_started' };
    }
  }

  async status(request: McpQaStatusRequest, _context: QaMcpOperationContext): Promise<McpQaStatusResponse> {
    this.calls.status += 1;
    const run = this.#run(request);
    return { contract_version: 1, project: run.project, run_id: run.run_id, lifecycle: run.lifecycle, updated_at: now, stage: run.lifecycle.execution_status === 'not_started' ? 'generation' : 'execution', counts: { completed: run.lifecycle.status === 'awaiting_review' || run.lifecycle.status === 'approved_for_execution' ? 5 : 1, total: 5 }, blocker_codes: [], summary: run.lifecycle.status === 'awaiting_review' ? 'Draft scenarios are ready for review.' : 'QA run is in progress.' };
  }

  async result(request: McpQaResultRequest, _context: QaMcpOperationContext): Promise<McpQaResultResponse> {
    this.calls.result += 1;
    const run = this.#run(request);
    if(request.section==='evidence'&&!_context.host_authorization?.evidence_read_authorized)throw new QaMcpError('unauthorized','Evidence reads are not authorized.');
    let offset = 0;
    if (request.cursor) {
      const cursor = this.#cursors.get(request.cursor);
      if (!cursor || !sameProject(cursor.project, request.project) || cursor.run_id !== request.run_id || cursor.section !== request.section) throw new QaMcpError('invalid_request', 'Result cursor is invalid for this project, run, or section.');
      offset = cursor.offset;
    }
    const coverage = { total_requirements: 1, covered_count: 1, uncovered_count: 0, coverage_percent: 100 };
    const recordedOutcomes = [...run.results.values()].map(result => result.outcome);
    const unrecorded = Math.max(0, run.approved_scenario_ids.length - recordedOutcomes.length);
    const summary = {
      summary: 'Draft QA scenarios are available.', scenario_count: run.scenarios.length,
      scenario_preview: run.scenarios.slice(0, 5).map(item => ({ scenario_id: item.scenario_id, revision: item.revision, title: item.title, summary: item.description.slice(0, 160), confidence: item.confidence })),
      coverage, token_usage: { input_tokens: 120, output_tokens: 80 }, unresolved_questions: [],
      references: [{ reference_id: 'evidence-1', kind: 'evidence' as const, label: 'Validated fixture evidence', revision: 'run:qa-1' }],
      ...(run.decision ? { review: { decision: run.decision, scenario_set_revision: run.scenario_set_revision, selected_count: run.approved_scenario_ids.length, feedback_count: 0, decided_at: now } } : {}),
      execution: {
        status: run.lifecycle.execution_status === 'executing' ? 'executing' as const : run.lifecycle.execution_status,
        ...(run.execution_id ? { execution_id: run.execution_id } : {}),
        passed: recordedOutcomes.filter(outcome => outcome === 'passed').length,
        failed: recordedOutcomes.filter(outcome => outcome === 'failed').length,
        blocked: recordedOutcomes.filter(outcome => outcome === 'blocked').length,
        not_run: recordedOutcomes.filter(outcome => outcome === 'not_run').length + unrecorded,
        summary: recordedOutcomes.length ? 'Recorded scenario outcomes are available.' : 'No scenario outcomes have been recorded.',
      },
    };
    if (request.section === 'summary') return { contract_version: 1, project: run.project, run_id: run.run_id, section: 'summary', result: summary };
    const items = request.section === 'evidence'
      ? [{ evidence_ref: { reference_id: 'evidence-1', kind: 'evidence' as const, label: 'Validated fixture evidence', revision: 'run:qa-1' }, excerpt: 'Fixture evidence was validated for this project.', confidence: 0.95 }]
      : request.section === 'execution_handoff'
        ? run.scenarios.filter(item => run.approved_scenario_ids.includes(item.scenario_id))
        : run.scenarios;
    const limit = request.limit ?? 10;
    const page = items.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const nextCursor = nextOffset < items.length ? this.#newCursor(run, request.section, nextOffset) : undefined;
    if (request.section === 'scenarios') return { contract_version: 1, project: run.project, run_id: run.run_id, section: 'scenarios', result: summary, scenarios: page.map(item => ({ scenario_id: item.scenario_id, revision: item.revision, title: item.title, summary: item.description.slice(0, 160), confidence: item.confidence })), ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    if (request.section === 'scenario_details') return { contract_version: 1, project: run.project, run_id: run.run_id, section: 'scenario_details', result: summary, scenario_set_revision: run.scenario_set_revision, scenario_details: page as Scenario[], ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    if (request.section === 'evidence') return { contract_version: 1, project: run.project, run_id: run.run_id, section: 'evidence', result: summary, evidence: page as McpQaResultResponse['evidence'], ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    if (!run.execution_id) throw new QaMcpError('invalid_state', 'No approved execution handoff is active.');
    return { contract_version: 1, project: run.project, run_id: run.run_id, section: 'execution_handoff', result: summary, handoff_scenarios: page as Scenario[], ...(nextCursor ? { next_cursor: nextCursor } : {}) };
  }

  async cancel(request: McpQaCancelRequest, _context: QaMcpOperationContext): Promise<McpQaCancelResponse> {
    this.calls.cancel += 1;
    const run = this.#run(request);
    const cancelKey=`${run.run_id}:${request.idempotency_key}`,cancelHash=stable(request),prior=this.#cancelKeys.get(cancelKey);
    if(prior){if(prior.hash!==cancelHash)throw new QaMcpError('conflict','Cancel request ID was reused with different input.');return prior.response;}
    if (run.lifecycle.execution_status === 'executing') {
      run.cancel_requested = true;
      const response={ contract_version: 1 as const, project: run.project, run_id: run.run_id, lifecycle: run.lifecycle, accepted: true, stop_requested: true, summary: 'Cooperative execution stop requested.' };
      this.#cancelKeys.set(cancelKey,{hash:cancelHash,response});return response;
    }
    if (run.lifecycle.execution_status === 'not_started' && ['generating', 'revising'].includes(run.lifecycle.generation_status)) {
      run.lifecycle = { status: 'cancelled', generation_status: 'cancelled', execution_status: 'not_started' };
      run.cancel_requested = true;
      const response={ contract_version: 1 as const, project: run.project, run_id: run.run_id, lifecycle: run.lifecycle, accepted: true, stop_requested: false, summary: 'QA generation cancelled.' };
      this.#cancelKeys.set(cancelKey,{hash:cancelHash,response});return response;
    }
    const response={ contract_version: 1 as const, project: run.project, run_id: run.run_id, lifecycle: run.lifecycle, accepted: false, stop_requested: false, summary: 'QA run is already terminal.' };
    this.#cancelKeys.set(cancelKey,{hash:cancelHash,response});return response;
  }

  async review(request: McpQaReviewRequest, context: QaMcpOperationContext): Promise<McpQaReviewResponse> {
    this.calls.review += 1;
    const run = this.#run(request);
    if (!context.host_authorization?.review_authorized) throw new QaMcpError('unauthorized', 'Review is not authorized by the trusted host.');
    const selected = request.scenario_ids ?? (request.feedback?.map(item => item.scenario_id) ?? run.scenarios.map(item => item.scenario_id));
    if (request.decision === 'approve_and_execute' && (!context.host_authorization.execution_authorization?.explicit_human_approval || !context.host_authorization.execution_authorization.authorization_id)) throw new QaMcpError('unauthorized', 'Approval requires explicit trusted-host human approval.');
    const key = `${run.run_id}:${request.request_id}`;
    const hash = stable(request);
    const previous = this.#reviewKeys.get(key);
    if (previous && previous.hash !== hash) throw new QaMcpError('conflict', 'Review request ID was reused with different input.');
    if (previous) return { ...previous.response, created: false };
    if (request.revision !== run.scenario_set_revision) throw new QaMcpError('stale_revision', 'Review references a stale scenario revision.');
    if (!['awaiting_review', 'revising'].includes(run.lifecycle.generation_status)) throw new QaMcpError('invalid_state', 'QA run is not awaiting review.');
    if (selected.length === 0 || selected.some(id => !run.scenarios.some(item => item.scenario_id === id))) throw new QaMcpError('invalid_request', 'Review scenario selection is empty or invalid.');
    run.decision = request.decision;
    run.approved_scenario_ids = request.decision === 'approve_and_execute' ? [...selected] : [];
    if (request.decision === 'approve_and_execute') run.lifecycle = { status: 'approved_for_execution', generation_status: 'approved_for_execution', execution_status: 'not_started' };
    else if (request.decision === 'request_changes') run.lifecycle = { status: 'revising', generation_status: 'revising', execution_status: 'not_started' };
    else run.lifecycle = { status: 'rejected', generation_status: 'rejected', execution_status: 'not_started' };
    const response:McPQaReviewResponse={ contract_version: 1, project: run.project, run_id: run.run_id, lifecycle: run.lifecycle, created: true, review: { decision: request.decision, scenario_set_revision: run.scenario_set_revision, selected_count: selected.length, feedback_count: request.feedback?.length ?? 0, decided_at: now }, summary: request.decision === 'approve_and_execute' ? 'Selected scenarios approved.' : request.decision === 'request_changes' ? 'Targeted revision requested.' : 'QA run rejected.' };
    this.#reviewKeys.set(key, { hash, response });
    return response;
  }

  async executionStart(request: McpQaExecutionStartRequest, _context: QaMcpOperationContext): Promise<McpQaExecutionStartResponse> {
    this.calls.executionStart += 1;
    const run = this.#run(request);
    if (request.revision !== run.scenario_set_revision) throw new QaMcpError('stale_revision', 'Execution references a stale scenario revision.');
    if (run.lifecycle.generation_status !== 'approved_for_execution' || run.approved_scenario_ids.length === 0) throw new QaMcpError('invalid_state', 'Execution requires approved scenarios.');
    const key = `${run.run_id}:${request.request_id}`;
    const hash = stable({ revision: request.revision, approved: run.approved_scenario_ids });
    const previous = this.#executionKeys.get(key);
    if (previous && previous.hash !== hash) throw new QaMcpError('conflict', 'Execution start request ID was reused with different input.');
    if (previous) return this.#executionResponse(run, previous.execution_id, false, request.limit ?? 10);
    if (run.execution_id) throw new QaMcpError('conflict', 'Another QA execution attempt is active.');
    run.execution_id = `execution-${randomUUID()}`;
    run.execution_request_id = request.request_id;
    run.lifecycle = { status: 'executing', generation_status: 'approved_for_execution', execution_status: 'executing' };
    this.#executionKeys.set(key, { hash, execution_id: run.execution_id });
    return this.#executionResponse(run, run.execution_id, true, request.limit ?? 10);
  }

  #executionResponse(run: FakeRun, executionId: string, created: boolean, limit: number): McpQaExecutionStartResponse {
    const scenarios = run.scenarios.filter(item => run.approved_scenario_ids.includes(item.scenario_id));
    const page = scenarios.slice(0, limit);
    return { contract_version: 1, project: run.project, run_id: run.run_id, execution_id: executionId, attempt_number: 1, created, scenario_set_revision: run.scenario_set_revision, approved_scenario_ids: [...run.approved_scenario_ids], handoff_scenarios: page, ...(page.length < scenarios.length ? { next_cursor: this.#newCursor(run, 'execution_handoff', page.length) } : {}), summary: 'Approved scenario handoff claimed.' };
  }

  async executionRecord(request: McpQaExecutionRecordRequest, _context: QaMcpOperationContext): Promise<McpQaExecutionRecordResponse> {
    this.calls.executionRecord += 1;
    const run = this.#run(request);
    if (run.execution_id !== request.execution_id) throw new QaMcpError('invalid_state', 'Execution attempt is not active in this project.');
    const key = `${run.execution_id}:${request.request_id}`;
    const hash = stable(request);
    const previous = this.#recordKeys.get(key);
    if (previous) {
      if (previous.hash !== hash) throw new QaMcpError('conflict', 'Execution result request ID was reused with different data.');
      return { ...previous.response, created: false };
    }
    if (!run.approved_scenario_ids.includes(request.scenario_id)) throw new QaMcpError('invalid_request', 'Scenario is outside the approved selection.');
    for (const ref of request.evidence_refs ?? []) {
      if (!sameProject(ref.project, run.project) || ref.reference_id !== this.validEvidenceReference.reference_id || ref.revision !== this.validEvidenceReference.revision) throw new QaMcpError('invalid_reference', 'Execution result contains an unvalidated evidence reference.');
    }
    if (run.results.has(request.scenario_id)) throw new QaMcpError('conflict', 'Scenario outcome was already recorded.');
    if (run.lifecycle.execution_status !== 'executing') throw new QaMcpError('invalid_state', 'Execution attempt is not active in this project.');
    const response: McpQaExecutionRecordResponse = { contract_version: 1, project: run.project, run_id: run.run_id, execution_id: request.execution_id, scenario_id: request.scenario_id, outcome: request.outcome, created: true, summary: 'Scenario execution outcome recorded.' };
    run.results.set(request.scenario_id, { request_id: request.request_id, outcome: request.outcome });
    if (this.#finalizeOnComplete && run.approved_scenario_ids.every(scenarioId => run.results.has(scenarioId))) {
      const allPassed = run.approved_scenario_ids.every(scenarioId => run.results.get(scenarioId)?.outcome === 'passed');
      const finalStatus = allPassed ? 'completed' as const : 'partial' as const;
      run.lifecycle = { status: finalStatus, generation_status: 'approved_for_execution', execution_status: finalStatus };
    }
    this.#recordKeys.set(key, { hash, response });
    return response;
  }
}
