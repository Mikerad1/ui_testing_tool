import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { cpus, arch, platform, release, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import {
  ContextPackSchema,
  EvidenceChunkSchema,
  McpResultResponseSchema,
  RequirementSchema,
  ScenarioSchema,
  type ContextPack,
  type CoverageReport,
  type EmbeddingPort,
  type EvidenceChunk,
  type GenerationOutput,
  type GenerationPort,
  type GenerationPortInput,
  type QaPortResult,
  type QaProjectIdentity,
  type Requirement,
  type RerankingPort,
  type Scenario,
  type SourceRef,
} from './contracts/index.js';
import { buildContextPacks, type ContextPackTokenCounter, type TokenMeasurement } from './context-pack-builder.js';
import { evaluateDecisionGates, type DecisionProvider, type DecisionProviderRequest } from './decision-gates.js';
import { createScenarioGenerationService } from './scenario-generation.js';
import {
  InMemoryQaLexicalIndex,
  InMemoryQaSourceProvider,
  QaLexicalRetriever,
  type QaRetrievalChunk,
} from './retrieval/index.js';
import { createSemanticRetrievalPort } from './semantic-adapters.js';
import { validateQa16, type Qa16ScenarioMetadata } from './validation.js';

const MeasurementQualitySchema = z.enum(['exact', 'estimated', 'unavailable']);
const MeasurementSchema = z.object({
  value: z.number().finite().nonnegative().nullable(),
  quality: MeasurementQualitySchema,
}).strict().superRefine((value, ctx) => {
  if ((value.value === null) !== (value.quality === 'unavailable')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['quality'], message: 'Unavailable measurements must have a null value.' });
  }
});
export type QaBenchmarkMeasurement = z.infer<typeof MeasurementSchema>;

const ScenarioTemplateSchema = z.object({
  scenario: ScenarioSchema,
  required_evidence_ids: z.array(z.string().min(1).max(128)).max(100),
  expected_behavior: z.object({kind: z.string().min(1).max(128), description: z.string().min(1).max(1000)}).strict(),
  assertions: z.array(z.string().min(1).max(1000)).min(1).max(100),
  revised_scenario: ScenarioSchema.optional(),
}).strict();

export const QaBenchmarkFixtureSchema = z.object({
  ticket_id: z.string().min(1).max(128),
  title: z.string().min(1).max(300),
  project: z.object({project_id: z.string().min(1).max(128), environment_id: z.string().min(1).max(128)}).strict(),
  requirements: RequirementSchema.array().min(1).max(250),
  evidence: EvidenceChunkSchema.array().max(500),
  mandatory_evidence_ids: z.array(z.string().min(1).max(128)).max(100),
  expected_scenario_ids: z.array(z.string().min(1).max(128)).min(1).max(100),
  approved_scenario_ids: z.array(z.string().min(1).max(128)).max(100),
  expected_assertion_ids: z.array(z.string().min(1).max(128)).max(500),
  semantic_priorities: z.record(z.number().finite()).optional(),
  decision_relevant_evidence_ids: z.array(z.string().min(1).max(128)).optional(),
  scenarios: z.array(ScenarioTemplateSchema).min(1).max(100),
  revision: z.object({scenario_id: z.string().min(1).max(128), comment: z.string().min(1).max(2000), requirement_id: z.string().min(1).max(128).optional()}).strict().optional(),
  execution: z.object({browser_tool_calls_estimate: z.number().int().min(0).max(100_000), passed_assertion_ids: z.array(z.string().min(1).max(128)).max(500)}).strict(),
}).strict().superRefine((fixture, ctx) => {
  const reqIds = new Set(fixture.requirements.map(item => item.requirement_id));
  const evidenceIds = new Set(fixture.evidence.map(item => item.evidence_id));
  const scenarioIds = new Set(fixture.scenarios.map(item => item.scenario.scenario_id));
  for (const [index, evidenceId] of fixture.mandatory_evidence_ids.entries()) {
    if (!evidenceIds.has(evidenceId)) ctx.addIssue({code: z.ZodIssueCode.custom, path: ['mandatory_evidence_ids', index], message: `Unknown mandatory evidence ${evidenceId}.`});
  }
  for (const [index, id] of fixture.expected_scenario_ids.entries()) {
    if (!scenarioIds.has(id)) ctx.addIssue({code: z.ZodIssueCode.custom, path: ['expected_scenario_ids', index], message: `Unknown expected scenario ${id}.`});
  }
  for (const [index, id] of fixture.approved_scenario_ids.entries()) {
    if (!fixture.expected_scenario_ids.includes(id)) ctx.addIssue({code: z.ZodIssueCode.custom, path: ['approved_scenario_ids', index], message: `Approval target ${id} is not expected.`});
  }
  for (const [index, template] of fixture.scenarios.entries()) {
    if (!scenarioIds.has(template.scenario.scenario_id)) continue;
    for (const [evidenceIndex, id] of template.required_evidence_ids.entries()) {
      if (!evidenceIds.has(id)) ctx.addIssue({code: z.ZodIssueCode.custom, path: ['scenarios', index, 'required_evidence_ids', evidenceIndex], message: `Unknown scenario evidence ${id}.`});
    }
    for (const [requirementIndex, id] of template.scenario.requirement_ids.entries()) {
      if (!reqIds.has(id)) ctx.addIssue({code: z.ZodIssueCode.custom, path: ['scenarios', index, 'scenario', 'requirement_ids', requirementIndex], message: `Unknown scenario requirement ${id}.`});
    }
  }
  for (const [path, values] of [
    [['mandatory_evidence_ids'], fixture.mandatory_evidence_ids],
    [['expected_scenario_ids'], fixture.expected_scenario_ids],
    [['approved_scenario_ids'], fixture.approved_scenario_ids],
    [['expected_assertion_ids'], fixture.expected_assertion_ids],
  ] as const) {
    if (new Set(values).size !== values.length) ctx.addIssue({code: z.ZodIssueCode.custom, path: [...path], message: 'Fixture ID lists must not contain duplicates.'});
  }
});
export type QaBenchmarkFixture = z.infer<typeof QaBenchmarkFixtureSchema>;

const TraceStageSchema = z.enum(['host_context', 'retrieval', 'generation', 'revision', 'execution']);
const TraceMetricSchema = z.object({value: z.number().finite().nonnegative(), quality: z.enum(['exact', 'estimated'])}).strict();
export const QaBenchmarkManualTraceSchema = z.object({
  schema_version: z.literal(1),
  ticket_id: z.string().min(1).max(128),
  calls: z.array(z.object({
    stage: TraceStageSchema,
    retry: z.boolean().optional(),
    status: z.enum(['success', 'failure']).optional(),
    provider: z.string().min(1).max(128).optional(),
    model: z.string().min(1).max(128).optional(),
    model_revision: z.string().min(1).max(256).optional(),
    input_tokens: TraceMetricSchema.optional(),
    output_tokens: TraceMetricSchema.optional(),
    latency_ms: TraceMetricSchema.optional(),
    tool_calls: TraceMetricSchema.optional(),
    browser_tool_calls: TraceMetricSchema.optional(),
    request_bytes: TraceMetricSchema.optional(),
    response_bytes: TraceMetricSchema.optional(),
  }).strict()).max(1000),
  expected_scenario_ids: z.array(z.string().min(1).max(128)).optional(),
  approved_scenario_ids: z.array(z.string().min(1).max(128)).optional(),
  executed_assertion_ids: z.array(z.string().min(1).max(128)).optional(),
}).strict();
export type QaBenchmarkManualTrace = z.infer<typeof QaBenchmarkManualTraceSchema>;

const StageNameSchema = z.enum(['selection_lexical', 'selection_semantic', 'selection_decision', 'generation', 'revision', 'execution', 'host_context']);
export type QaBenchmarkStageName = z.infer<typeof StageNameSchema>;
const CallMetricSchema = z.object({
  stage: StageNameSchema,
  provider: z.string().min(1).max(128),
  model: z.string().min(1).max(128).optional(),
  model_revision: z.string().min(1).max(256).optional(),
  input_tokens: MeasurementSchema,
  output_tokens: MeasurementSchema,
  request_bytes: MeasurementSchema,
  response_bytes: MeasurementSchema,
  latency_ms: MeasurementSchema,
  status: z.enum(['success', 'failure']),
}).strict();
export type QaBenchmarkCallMetric = z.infer<typeof CallMetricSchema>;
const StageMetricSchema = z.object({
  status: z.enum(['measured', 'simulated', 'failed', 'not_run', 'unavailable']),
  provider_calls: z.number().int().min(0),
  retries: z.number().int().min(0),
  retries_known: z.boolean(),
  failures: z.number().int().min(0),
  failures_known: z.boolean(),
  input_tokens: MeasurementSchema,
  output_tokens: MeasurementSchema,
  latency_ms: MeasurementSchema,
  request_bytes: MeasurementSchema,
  response_bytes: MeasurementSchema,
  local_compute_ms: MeasurementSchema,
  tool_calls: MeasurementSchema,
  browser_tool_calls: MeasurementSchema,
  model_versions: z.array(z.string().min(1).max(512)).max(50),
  calls: z.array(CallMetricSchema).max(10_000),
}).strict();
export type QaBenchmarkStageMetric = z.infer<typeof StageMetricSchema>;
const QualityMetricSchema = z.object({
  expected_ids: z.array(z.string().min(1).max(128)),
  covered_ids: z.array(z.string().min(1).max(128)),
  missed_ids: z.array(z.string().min(1).max(128)),
  coverage_percent: z.number().min(0).max(100),
  quality: z.enum(['measured', 'estimated', 'unavailable']),
}).strict();
export type QaBenchmarkQualityMetric = z.infer<typeof QualityMetricSchema>;
const StrategyReportSchema = z.object({
  strategy: z.enum(['full_context', 'lexical', 'semantic', 'decision']),
  status: z.enum(['completed', 'failed', 'abstained', 'unavailable']),
  unavailable_reason: z.string().max(500).optional(),
  fallback_reason: z.string().max(128).optional(),
  selected_evidence_ids: z.array(z.string().min(1).max(128)),
  omitted_evidence_ids: z.array(z.string().min(1).max(128)),
  truncated_evidence_ids: z.array(z.string().min(1).max(128)),
  mandatory_evidence_retention_percent: z.number().min(0).max(100),
  context_input_tokens: MeasurementSchema,
  exact_duplicates: z.number().int().min(0),
  near_duplicates: z.number().int().min(0),
  failure_count: z.number().int().min(0),
  abstention_count: z.number().int().min(0),
  expected_scenario_coverage: QualityMetricSchema,
  requirement_coverage: QualityMetricSchema,
  approval_coverage: QualityMetricSchema,
  assertion_coverage: QualityMetricSchema,
  executed_assertion_coverage: QualityMetricSchema,
  rollout_eligible: z.boolean(),
  quality_preserved_vs_full_context: z.boolean(),
  token_reduction_vs_full_context_percent: z.number().finite().nullable(),
  token_reduction_quality: MeasurementQualitySchema,
  cost_savings_vs_full_context_percent: z.number().finite().nullable(),
  cost_savings_quality: MeasurementQualitySchema,
  stages: z.record(StageNameSchema, StageMetricSchema),
}).strict();
export type QaBenchmarkStrategyReport = z.infer<typeof StrategyReportSchema>;

const TicketReportSchema = z.object({
  ticket_id: z.string().min(1).max(128),
  title: z.string().min(1).max(300),
  strategies: z.array(StrategyReportSchema).min(2),
  manual_baseline: z.object({
    available: z.boolean(),
    stages: z.record(TraceStageSchema, StageMetricSchema),
    expected_scenario_coverage: QualityMetricSchema,
    approval_coverage: QualityMetricSchema,
    executed_assertion_coverage: QualityMetricSchema,
  }).strict(),
}).strict();
export type QaBenchmarkTicketReport = z.infer<typeof TicketReportSchema>;

export const QaBenchmarkReportSchema = z.object({
  schema_version: z.literal(1),
  benchmark: z.literal('qa-22'),
  mode: z.enum(['fixtures', 'injected_providers']),
  generated_at: z.string().datetime({offset: true}),
  environment: z.object({
    node: z.string(), os: z.string(), os_release: z.string(), architecture: z.string(),
    cpu_model: z.string().nullable(), cpu_cores: z.number().int().min(1), ram_bytes: z.number().int().nonnegative(),
  }).strict(),
  measurement_notes: z.array(z.string().min(1).max(1000)).max(50),
  tickets: z.array(TicketReportSchema).min(1),
  aggregate: z.object({strategies: z.array(z.object({
    strategy: z.enum(['full_context', 'lexical', 'semantic', 'decision']),
    tickets: z.number().int().min(0),
    completed: z.number().int().min(0),
    failed: z.number().int().min(0),
    abstained: z.number().int().min(0),
    mean_context_input_tokens: MeasurementSchema,
    mean_generation_input_tokens: MeasurementSchema,
    mean_generation_output_tokens: MeasurementSchema,
    mean_latency_ms: MeasurementSchema,
    mean_expected_coverage_percent: MeasurementSchema,
    mandatory_evidence_retention_percent: MeasurementSchema,
    mean_exact_duplicates: MeasurementSchema,
    mean_near_duplicates: MeasurementSchema,
    mean_approval_coverage_percent: MeasurementSchema,
    mean_assertion_coverage_percent: MeasurementSchema,
    mean_executed_assertion_coverage_percent: MeasurementSchema,
    mean_omitted_evidence_count: MeasurementSchema,
    mean_truncated_evidence_count: MeasurementSchema,
    total_provider_calls: z.number().int().min(0),
    total_provider_retries: z.number().int().min(0),
    total_provider_failures: z.number().int().min(0),
    total_selection_input_tokens: MeasurementSchema,
    total_selection_output_tokens: MeasurementSchema,
    total_generation_input_tokens: MeasurementSchema,
    total_generation_output_tokens: MeasurementSchema,
    total_revision_input_tokens: MeasurementSchema,
    total_revision_output_tokens: MeasurementSchema,
    total_execution_input_tokens: MeasurementSchema,
    total_execution_output_tokens: MeasurementSchema,
    total_host_response_tokens: MeasurementSchema,
    total_host_response_bytes: MeasurementSchema,
    total_local_retrieval_compute_ms: MeasurementSchema,
    total_local_semantic_compute_ms: MeasurementSchema,
    total_local_decision_compute_ms: MeasurementSchema,
    rollout_eligible_tickets: z.number().int().min(0),
  }).strict()).max(4), manual_baseline: z.object({
    tickets: z.number().int().min(0),
    available_tickets: z.number().int().min(0),
    stages: z.record(TraceStageSchema, StageMetricSchema),
  }).strict()}).strict(),
}).strict();
export type QaBenchmarkReport = z.infer<typeof QaBenchmarkReportSchema>;

export type QaBenchmarkExecutionInput = {
  ticket_id: string;
  project: QaProjectIdentity;
  scenarios: readonly Scenario[];
  approved_scenario_ids: readonly string[];
  expected_assertion_ids: readonly string[];
};
export const QaBenchmarkExecutionResultSchema = z.object({
  executed_assertion_ids: z.array(z.string().min(1).max(128)).max(500),
  browser_tool_calls: z.number().int().min(0).max(100_000),
  input_tokens: z.number().int().min(0).max(1_000_000_000).optional(),
  output_tokens: z.number().int().min(0).max(1_000_000_000).optional(),
}).strict();
export type QaBenchmarkExecutionResult = z.infer<typeof QaBenchmarkExecutionResultSchema>;
export interface QaBenchmarkExecutionAdapter {
  execute(input: QaBenchmarkExecutionInput): Promise<QaBenchmarkExecutionResult>;
}

export type QaBenchmarkProviders = {
  generation?: GenerationPort;
  embedding?: EmbeddingPort;
  reranking?: RerankingPort;
  semantic_model_revision?: string;
  decision?: DecisionProvider;
  execution?: QaBenchmarkExecutionAdapter;
  provider_identity?: Partial<Record<'generation' | 'semantic' | 'decision', QaBenchmarkProviderIdentity>>;
};
export type QaBenchmarkProviderIdentity = {provider: string; model?: string; model_revision?: string};

export type QaBenchmarkOptions = {
  fixtures: readonly QaBenchmarkFixture[];
  token_counter: ContextPackTokenCounter;
  mode?: 'fixtures' | 'injected_providers';
  providers?: QaBenchmarkProviders;
  manual_traces?: readonly QaBenchmarkManualTrace[];
  max_context_tokens?: number;
  reserved_output_tokens?: number;
  max_input_tokens_per_run?: number;
  max_selected_evidence?: number;
  max_generation_attempts?: number;
  clock?: () => Date;
  monotonic_clock?: () => number;
  environment?: QaBenchmarkReport['environment'];
};

type MutableCall = {value: QaBenchmarkCallMetric; category: 'selection_lexical' | 'selection_semantic' | 'selection_decision' | 'generation' | 'revision' | 'execution'; signature: string};
const STRATEGIES = ['full_context', 'lexical', 'semantic', 'decision'] as const;
const STAGES = ['selection_lexical', 'selection_semantic', 'selection_decision', 'generation', 'revision', 'execution', 'host_context'] as const;

export function createQaBenchmarkTokenCounter(): ContextPackTokenCounter {
  return {measure: (input: string): TokenMeasurement => ({tokens: Math.max(1, Math.ceil(Buffer.byteLength(input, 'utf8') / 4)), mode: 'estimate'})};
}

export function parseQaBenchmarkManualTrace(text: string): QaBenchmarkManualTrace {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('Manual benchmark trace must contain valid JSON.'); }
  const parsed = QaBenchmarkManualTraceSchema.safeParse(value);
  if (!parsed.success) throw new Error('Manual benchmark trace does not match QA-22 trace schema.');
  return parsed.data;
}

/**
 * Runs fixture or explicitly injected provider comparisons. The QA report contains
 * metrics and fixture IDs only; source text, credentials and provider errors are not copied.
 */
export async function runQaBenchmark(options: QaBenchmarkOptions): Promise<QaBenchmarkReport> {
  if (!options || !Array.isArray(options.fixtures) || options.fixtures.length === 0) throw new Error('At least one QA benchmark fixture is required.');
  if (!options.token_counter || typeof options.token_counter.measure !== 'function') throw new Error('A QA benchmark token counter must be injected.');
  const fixtures = options.fixtures.map(validateFixture);
  if (new Set(fixtures.map(item => item.ticket_id)).size !== fixtures.length) throw new Error('QA benchmark ticket IDs must be unique.');
  const traces = new Map((options.manual_traces ?? []).map(trace => {
    const parsed = QaBenchmarkManualTraceSchema.safeParse(trace);
    if (!parsed.success) throw new Error('A manual benchmark trace does not match QA-22 trace schema.');
    return [parsed.data.ticket_id, parsed.data] as const;
  }));
  if (traces.size !== (options.manual_traces ?? []).length) throw new Error('Manual benchmark traces must have unique ticket IDs.');
  const fixturesById = new Map(fixtures.map(item => [item.ticket_id, item]));
  for (const trace of traces.values()) {
    const fixture = fixturesById.get(trace.ticket_id);
    if (!fixture) throw new Error(`Manual trace references unknown ticket ${trace.ticket_id}.`);
    const knownScenarios = new Set(fixture.expected_scenario_ids);
    if ([...(trace.expected_scenario_ids ?? []), ...(trace.approved_scenario_ids ?? [])].some(id => !knownScenarios.has(id))) {
      throw new Error(`Manual trace for ${trace.ticket_id} references an unknown expected or approved scenario.`);
    }
    if ((trace.executed_assertion_ids ?? []).some(id => !fixture.expected_assertion_ids.includes(id))) {
      throw new Error(`Manual trace for ${trace.ticket_id} references an unknown expected assertion.`);
    }
  }
  const clock = options.clock ?? (() => new Date());
  const monotonicClock = options.monotonic_clock ?? (() => performance.now());
  const providers = options.providers ?? {};
  const ticketReports: QaBenchmarkTicketReport[] = [];
  for (const fixture of fixtures) {
    const reports: QaBenchmarkStrategyReport[] = [];
    const strategyCalls = new Map<string, MutableCall[]>();
    for (const strategy of STRATEGIES) strategyCalls.set(strategy, []);
    reports.push(await runStrategy(fixture, 'full_context', options, providers, strategyCalls.get('full_context')!, clock, monotonicClock));
    reports.push(await runStrategy(fixture, 'lexical', options, providers, strategyCalls.get('lexical')!, clock, monotonicClock));
    reports.push(providers.embedding || providers.reranking
      ? await runStrategy(fixture, 'semantic', options, providers, strategyCalls.get('semantic')!, clock, monotonicClock)
      : unavailableStrategy(fixture, 'semantic', 'No embedding or reranking provider was supplied.'));
    reports.push(providers.decision
      ? await runStrategy(fixture, 'decision', options, providers, strategyCalls.get('decision')!, clock, monotonicClock)
      : unavailableStrategy(fixture, 'decision', 'No decision provider was supplied.'));
    const fullReport = reports.find(item => item.strategy === 'full_context')!;
    const fullCost = totalCostTokens(fullReport);
    const withSavings = reports.map(report => {
      const candidateCost = totalCostTokens(report);
      const reduction = report.strategy === 'full_context' || fullCost.value === null
        ? null
        : savingsPercent(fullCost.value, candidateCost.value);
      const reductionQuality = reduction === null
        ? 'unavailable' as const
        : fullCost.quality === 'estimated' || candidateCost.quality === 'estimated' ? 'estimated' as const : 'exact' as const;
      const preserved = report.strategy === 'full_context' || report.status === 'completed' && qualityNotLower(report, fullReport);
      return {
        ...report,
        quality_preserved_vs_full_context: preserved,
        token_reduction_vs_full_context_percent: reduction,
        token_reduction_quality: reductionQuality,
        cost_savings_vs_full_context_percent: report.strategy === 'full_context' || !preserved ? null : reduction,
        cost_savings_quality: report.strategy === 'full_context' || !preserved || reduction === null ? 'unavailable' as const : reductionQuality,
      };
    });
    const trace = traces.get(fixture.ticket_id);
    ticketReports.push({
      ticket_id: fixture.ticket_id,
      title: fixture.title,
      strategies: withSavings,
      manual_baseline: buildManualBaseline(fixture, trace),
    });
  }
  const report: QaBenchmarkReport = {
    schema_version: 1,
    benchmark: 'qa-22',
    mode: options.mode ?? (providers.generation || providers.embedding || providers.reranking || providers.decision || providers.execution ? 'injected_providers' : 'fixtures'),
    generated_at: clock().toISOString(),
    environment: options.environment ?? defaultEnvironment(),
    measurement_notes: [
      'Token estimates use the injected counter; the default counter estimates one token per four UTF-8 bytes.',
      'Fixture generator, selector and execution outputs are simulations, not model quality or browser performance claims.',
      'MCP response bytes measure the QA-01 compact result projection; initiating-agent tool calls require an imported trace.',
      'Human approval coverage is fixture-authored or trace-captured; model decision gates never authorize execution.',
      'Execution costs are simulated unless an execution adapter or manual trace supplies measurements; QA-21 host wiring is separate.',
    ],
    tickets: ticketReports,
    aggregate: {strategies: aggregateStrategies(ticketReports), manual_baseline: aggregateManual(ticketReports)},
  };
  return QaBenchmarkReportSchema.parse(report);
}

function validateFixture(value: unknown): QaBenchmarkFixture {
  const parsed = QaBenchmarkFixtureSchema.safeParse(value);
  if (!parsed.success) throw new Error('A QA benchmark fixture is invalid.');
  const requirements = RequirementSchema.array().safeParse(parsed.data.requirements);
  const evidence = EvidenceChunkSchema.array().safeParse(parsed.data.evidence);
  if (!requirements.success) throw new Error(`Fixture ${parsed.data.ticket_id} has invalid QA-01 requirements.`);
  if (!evidence.success) throw new Error(`Fixture ${parsed.data.ticket_id} has invalid QA-01 evidence.`);
  const scenarioIds = parsed.data.scenarios.map(item => item.scenario.scenario_id);
  if (new Set(scenarioIds).size !== scenarioIds.length) throw new Error(`Fixture ${parsed.data.ticket_id} repeats a scenario ID.`);
  if (new Set(parsed.data.evidence.map(item => item.evidence_id)).size !== parsed.data.evidence.length) throw new Error(`Fixture ${parsed.data.ticket_id} repeats an evidence ID.`);
  const scenarioAssertionIds = parsed.data.scenarios.flatMap(item => item.assertions.map(assertion => qaBenchmarkAssertionId(item.scenario.scenario_id, assertion)));
  if (new Set(scenarioAssertionIds).size !== scenarioAssertionIds.length) throw new Error(`Fixture ${parsed.data.ticket_id} repeats a generated assertion ID.`);
  if (parsed.data.expected_assertion_ids.some(id => !scenarioAssertionIds.includes(id))) throw new Error(`Fixture ${parsed.data.ticket_id} contains an expected assertion with no authored scenario.`);
  if (parsed.data.execution.passed_assertion_ids.some(id => !parsed.data.expected_assertion_ids.includes(id))) throw new Error(`Fixture ${parsed.data.ticket_id} contains a passed assertion outside the expected assertion set.`);
  return parsed.data;
}

function defaultEnvironment(): QaBenchmarkReport['environment'] {
  return {
    node: process.version,
    os: platform(),
    os_release: release(),
    architecture: arch(),
    cpu_model: cpus()[0]?.model ?? null,
    cpu_cores: Math.max(1, cpus().length),
    ram_bytes: totalmem(),
  };
}

function unavailableStrategy(fixture: QaBenchmarkFixture, strategy: 'semantic' | 'decision', reason: string): QaBenchmarkStrategyReport {
  return {
    strategy, status: 'unavailable', unavailable_reason: reason, selected_evidence_ids: [],
    omitted_evidence_ids: fixture.evidence.map(item => item.evidence_id), mandatory_evidence_retention_percent: 0,
    truncated_evidence_ids: [],
    context_input_tokens: unavailable(), exact_duplicates: 0, near_duplicates: 0, failure_count: 0, abstention_count: 0,
    expected_scenario_coverage: quality(fixture.expected_scenario_ids, [], 'unavailable'),
    requirement_coverage: quality(fixture.requirements.map((item: any) => item.requirement_id), [], 'unavailable'),
    approval_coverage: quality(fixture.approved_scenario_ids, [], 'unavailable'),
    assertion_coverage: quality(fixture.expected_assertion_ids, [], 'unavailable'),
    executed_assertion_coverage: quality(fixture.expected_assertion_ids, [], 'unavailable'),
    rollout_eligible: false, quality_preserved_vs_full_context: false, token_reduction_vs_full_context_percent: null,
    token_reduction_quality: 'unavailable', cost_savings_vs_full_context_percent: null, cost_savings_quality: 'unavailable',
    stages: unavailableStages(),
  };
}

async function runStrategy(
  fixture: QaBenchmarkFixture,
  strategy: 'full_context' | 'lexical' | 'semantic' | 'decision',
  options: QaBenchmarkOptions,
  providers: QaBenchmarkProviders,
  recordedCalls: MutableCall[],
  clock: () => Date,
  now: () => number,
): Promise<QaBenchmarkStrategyReport> {
  const stageStart = now();
  let selection = {evidence: [] as EvidenceChunk[], all: fixture.evidence.map(item => EvidenceChunkSchema.parse(item) as EvidenceChunk), fallback_reason: undefined as string | undefined};
  let lexicalComputeMs = 0;
  let semanticComputeMs = 0;
  let decisionComputeMs = 0;
  try {
    if (strategy === 'full_context') {
      selection = {...selection, evidence: selection.all};
    } else if (strategy === 'lexical' || strategy === 'semantic') {
      const retrieved = await retrieveFixtureLexically(fixture, now);
      lexicalComputeMs = retrieved.elapsed;
      let context = retrieved.context;
      if (strategy === 'semantic') {
        const semanticStart = now();
        const semanticCallStart = recordedCalls.length;
        const wrapped = wrapSemanticProviders(providers, recordedCalls, options.token_counter, providerIdentity(providers, 'semantic'), now);
        const semantic = createSemanticRetrievalPort({
          baseline: {retrieve: async () => ({ok: true, value: context})},
          model_revision: providers.semantic_model_revision ?? 'injected-semantic:v1',
          ...(wrapped.embedding ? {embedding: wrapped.embedding} : {}),
          ...(wrapped.reranking ? {reranking: wrapped.reranking} : {}),
        });
        const result = await semantic.retrieve({project: fixture.project, requirements: fixture.requirements as Requirement[], source_refs: fixture.evidence.map(item => item.source_ref)});
        if (result.ok) context = result.value;
        if (context.retrieval?.fallback_reason) selection.fallback_reason = context.retrieval.fallback_reason;
        const providerElapsed = recordedCalls.slice(semanticCallStart).reduce((sum, call) => sum + (call.value.latency_ms.value ?? 0), 0);
        semanticComputeMs = Math.max(0, now() - semanticStart - providerElapsed);
      }
      const mapped = mapRetrievedEvidence(context.evidence, fixture.evidence as EvidenceChunk[]);
      const ranked = strategy === 'semantic'
        ? [...mapped].sort((a, b) => (b.ranking_score ?? b.score ?? 0) - (a.ranking_score ?? a.score ?? 0))
        : mapped;
      selection = {...selection, evidence: ranked.slice(0, options.max_selected_evidence ?? 3), fallback_reason: selection.fallback_reason};
    } else {
      const decisionCallStart = recordedCalls.length;
      const wrapped = wrapDecisionProvider(providers.decision!, recordedCalls, options.token_counter, providerIdentity(providers, 'decision'), now);
      const mergedRef: SourceRef = {source_id: `fixture-implementation:${fixture.ticket_id}`, source_type: 'implementation', revision: `fixture:${fixture.ticket_id}`};
      const decisionStart = now();
      const decision = await evaluateDecisionGates({
        project: fixture.project,
        requirements: fixture.requirements,
        merged_pull_requests: [{pull_request_id: `fixture-pr:${fixture.ticket_id}`, merge_revision: `fixture:${fixture.ticket_id}`, source_ref: mergedRef}],
        linked_context: fixture.evidence.map(item => ({evidence_id: item.evidence_id, source_ref: item.source_ref, content: item.content, ...(fixture.mandatory_evidence_ids.includes(item.evidence_id) ? {mandatory: true} : {})})),
        candidate_test_types: ['functional', 'negative', 'security'],
      }, {provider: wrapped, now: clock});
      if (!decision.ok) throw new Error('Decision gate failed to return a conservative result.');
      const selected = new Set(decision.value.selected_evidence_ids);
      selection = {
        ...selection,
        evidence: selection.all.filter(item => selected.has(item.evidence_id) && !fixture.mandatory_evidence_ids.includes(item.evidence_id)),
      };
      const providerElapsed = recordedCalls.slice(decisionCallStart).reduce((sum, call) => sum + (call.value.latency_ms.value ?? 0), 0);
      decisionComputeMs = Math.max(0, now() - decisionStart - providerElapsed);
    }
  } catch {
    const failedStages = emptyStages();
    for (const category of ['selection_lexical', 'selection_semantic', 'selection_decision'] as const) {
      const metric = aggregateCalls(category, recordedCalls);
      if (metric.provider_calls) failedStages[category] = metric;
    }
    const failedStage = strategy === 'decision' ? 'selection_decision' : strategy === 'semantic' ? 'selection_semantic' : 'selection_lexical';
    if (!failedStages[failedStage]?.provider_calls) failedStages[failedStage] = localStageMetric('failed', Math.max(0, now() - stageStart), []);
    failedStages.host_context = measureHostResponse(fixture, strategy, [], options.token_counter);
    return failedStrategy(fixture, strategy, failedStages);
  }
  const mandatory = new Set(fixture.mandatory_evidence_ids);
  const mandatoryChunks = selection.all.filter(item => mandatory.has(item.evidence_id)).map(item => ({...item, mandatory: true}));
  const optional = selection.evidence.filter(item => !mandatory.has(item.evidence_id));
  const pack = buildContextPacks({
    project: fixture.project,
    instructions: `Generate behavior scenarios for ${fixture.ticket_id} from the supplied synthetic fixture.`,
    requirements: fixture.requirements as Requirement[],
    mandatory_evidence: mandatoryChunks,
    optional_excerpts: optional,
    source_refs: [...(fixture.requirements as Requirement[]).flatMap(item => item.source_refs), ...fixture.evidence.map(item => item.source_ref)],
    limits: {
      max_context_tokens: options.max_context_tokens ?? 16_384,
      reserved_output_tokens: options.reserved_output_tokens ?? 2_000,
      max_input_tokens_per_run: options.max_input_tokens_per_run ?? 16_384,
    },
    token_counter: options.token_counter,
    created_at: clock().toISOString(),
  });
  const selectedIds = [...new Set(pack.batches.flatMap(batch => batch.context.evidence.map(item => item.evidence_id)))];
  const selectedSet = new Set(selectedIds);
  const truncatedIds = pack.truncated_optional_items.map(item => item.evidence_id);
  const allIds = selection.all.map(item => item.evidence_id);
  const selectionMetrics = emptyStages();
  if (strategy === 'full_context') selectionMetrics.selection_lexical = localStageMetric('measured', Math.max(0, now() - stageStart), []);
  else if (strategy === 'lexical') selectionMetrics.selection_lexical = localStageMetric('measured', lexicalComputeMs, []);
  else if (strategy === 'semantic') {
    selectionMetrics.selection_lexical = localStageMetric('measured', lexicalComputeMs, []);
    selectionMetrics.selection_semantic = addLocalCompute(aggregateCalls('selection_semantic', recordedCalls), semanticComputeMs);
  } else selectionMetrics.selection_decision = addLocalCompute(aggregateCalls('selection_decision', recordedCalls), decisionComputeMs);
  const hostMetric = measureHostResponse(fixture, strategy, [], options.token_counter);
  selectionMetrics.host_context = hostMetric;
  if (pack.status === 'blocked' || !pack.batches.length) {
    return buildStrategyReport({fixture, strategy, status: 'failed', pack, selectedIds, allIds, truncatedIds, calls: recordedCalls, stages: selectionMetrics, contextTokens: pack.budget.aggregate_generator_input_tokens, qualityScenarios: [], executionAssertions: [], failureCount: 1, abstentionCount: 0, fallbackReason: selection.fallback_reason, revisionUsed: false});
  }

  const context = mergeBatches(pack.batches.map(item => item.context), fixture, clock);
  const generator = providers.generation ?? createFixtureGenerationPort(fixture);
  const wrappedGeneration = wrapGenerationProvider(generator, recordedCalls, options.token_counter, providerIdentity(providers, 'generation'), now);
  const generationService = createScenarioGenerationService(wrappedGeneration, {max_attempts: options.max_generation_attempts ?? 2, timeout_ms: 30_000});
  const generatedScenarios: Scenario[] = [];
  let generationFailed = false;
  let fixtureAbstention = false;
  for (const [batchIndex, batch] of pack.batches.entries()) {
    const batchRequirementIds = batch.context.requirements.map(item => item.requirement_id);
    const request = makeGenerationRequest(fixture, clock, batchRequirementIds, `${fixture.ticket_id}:${batchIndex + 1}`);
    const callStart = recordedCalls.length;
    const generated = await generationService.generate({request, context: batch.context});
    if (generated.ok) generatedScenarios.push(...generated.value.scenarios);
    else {
      markProviderCallsFailed(recordedCalls, callStart, 'generation');
      generationFailed = true;
      fixtureAbstention ||= generated.error.message.startsWith('Fixture generator abstained');
    }
  }
  let finalScenarios = [...generatedScenarios];
  const stageMetrics = {...selectionMetrics};
  stageMetrics.generation = aggregateCalls('generation', recordedCalls.filter(call => call.category === 'generation'));
  let revisionUsed = false;
  if (fixture.revision && !generationFailed) {
    const targeted = generatedScenarios.find(item => item.scenario_id === fixture.revision!.scenario_id);
    if (targeted) {
      revisionUsed = true;
      const revisionBatch = pack.batches.find(batch => targeted.requirement_ids.every(id => batch.context.requirements.some(item => item.requirement_id === id)));
      const revisionContext = revisionBatch?.context ?? context;
      const revisionRequest = makeGenerationRequest(fixture, clock, revisionContext.requirements.map(item => item.requirement_id), `${fixture.ticket_id}:revision`);
      const revisionCallStart = recordedCalls.length;
      const revisionOutput = await generationService.generate({
        request: revisionRequest,
        context: revisionContext,
        feedback: [{scenario_id: targeted.scenario_id, ...(fixture.revision.requirement_id ? {requirement_id: fixture.revision.requirement_id} : {}), comment: fixture.revision.comment}],
        selected_scenarios: [targeted],
        current_scenarios: generatedScenarios,
      });
      if (revisionOutput.ok) finalScenarios = revisionOutput.value.scenarios;
      else markProviderCallsFailed(recordedCalls, revisionCallStart, 'revision');
      stageMetrics.revision = aggregateCalls('revision', recordedCalls.filter(call => call.category === 'revision'));
      if (!revisionOutput.ok) stageMetrics.revision.failures = Math.max(1, stageMetrics.revision.failures);
    } else stageMetrics.revision = emptyStage('not_run');
  } else stageMetrics.revision = emptyStage(fixture.revision ? 'not_run' : 'unavailable');

  const metadata = metadataFor(fixture, finalScenarios);
  const approvalIds = fixture.approved_scenario_ids.filter(id => finalScenarios.some(scenario => scenario.scenario_id === id));
  const simulatedPassed = fixture.execution.passed_assertion_ids.filter(id => fixture.expected_assertion_ids.includes(id));
  let executedAssertions: string[] = [];
  let executionStage: QaBenchmarkStageMetric;
  if (!generationFailed && generatedScenarios.length && approvalIds.length) {
    const executionInput: QaBenchmarkExecutionInput = {ticket_id: fixture.ticket_id, project: fixture.project, scenarios: finalScenarios, approved_scenario_ids: approvalIds, expected_assertion_ids: fixture.expected_assertion_ids};
    const executionStart = now();
    if (providers.execution) {
      try {
        const rawResult = await providers.execution.execute(executionInput);
        const parsedResult = QaBenchmarkExecutionResultSchema.safeParse(rawResult);
        if (!parsedResult.success || parsedResult.data.executed_assertion_ids.some(id => !fixture.expected_assertion_ids.includes(id))) throw new Error('Execution adapter returned invalid benchmark telemetry.');
        const result = parsedResult.data;
        executedAssertions = [...result.executed_assertion_ids];
        const inputJson = JSON.stringify(executionInput);
        const responseJson = JSON.stringify(result);
        executionStage = {
          ...emptyStage('measured'), provider_calls: 1, retries_known: true, failures_known: true,
          input_tokens: numericMeasurement(result.input_tokens, options.token_counter.measure(inputJson)),
          output_tokens: numericMeasurement(result.output_tokens, options.token_counter.measure(responseJson)),
          latency_ms: exact(now() - executionStart), request_bytes: exact(Buffer.byteLength(inputJson)),
          response_bytes: exact(Buffer.byteLength(responseJson)), local_compute_ms: unavailable(), tool_calls: exact(1),
          browser_tool_calls: exact(result.browser_tool_calls), model_versions: [], calls: [],
        };
      } catch {
        executionStage = {...emptyStage('failed'), failures: 1, failures_known: true, retries_known: true, provider_calls: 1, tool_calls: exact(1)};
      }
    } else {
      const simulatedBrowserCalls = fixture.approved_scenario_ids.length
        ? Math.round(fixture.execution.browser_tool_calls_estimate * approvalIds.length / fixture.approved_scenario_ids.length)
        : 0;
      executedAssertions = simulatedPassed.filter(id => fixture.scenarios.some(template => finalScenarios.some(s => s.scenario_id === template.scenario.scenario_id) && template.assertions.some(text => qaBenchmarkAssertionId(template.scenario.scenario_id, text) === id)));
      const simulatedInput = JSON.stringify(executionInput);
      const simulatedOutput = JSON.stringify({executed_assertion_ids: executedAssertions, browser_tool_calls: simulatedBrowserCalls});
      executionStage = {
        ...emptyStage('simulated'), retries_known: true, failures_known: true,
        input_tokens: estimate(options.token_counter, simulatedInput), output_tokens: estimate(options.token_counter, simulatedOutput),
        request_bytes: exact(Buffer.byteLength(simulatedInput)), response_bytes: exact(Buffer.byteLength(simulatedOutput)),
        local_compute_ms: exact(now() - executionStart), tool_calls: estimated(approvalIds.length),
        browser_tool_calls: estimated(simulatedBrowserCalls),
      };
    }
  } else executionStage = emptyStage('not_run');
  stageMetrics.execution = executionStage;
  const hostProjection = measureHostResponse(fixture, strategy, finalScenarios, options.token_counter);
  stageMetrics.host_context = hostProjection;
  const executionOutcomes = Object.fromEntries(finalScenarios.map(scenario => {
    const expectedForScenario = (metadata[scenario.scenario_id]?.assertions ?? []).map(item => qaBenchmarkAssertionId(scenario.scenario_id, item)).filter(id => fixture.expected_assertion_ids.includes(id));
    return [scenario.scenario_id, {state: expectedForScenario.length && expectedForScenario.every(id => executedAssertions.includes(id)) ? 'passed' as const : 'not_run' as const, assertion_count: expectedForScenario.length, passed_assertion_count: expectedForScenario.filter(id => executedAssertions.includes(id)).length}];
  }));
  const applicableTypes = Object.fromEntries((fixture.requirements as Requirement[]).map(requirement => [
    requirement.requirement_id,
    [...new Set(finalScenarios.filter(scenario => scenario.requirement_ids.includes(requirement.requirement_id)).map(scenario => scenario.test_type ?? 'functional'))],
  ]));
  const validation = finalScenarios.length ? await validateQa16({
    project: fixture.project, context, requirements: fixture.requirements as Requirement[], scenarios: finalScenarios, metadata,
    options: {
      supported_test_types: [...new Set(finalScenarios.map(scenario => scenario.test_type ?? 'functional'))],
      applicable_test_types_by_requirement: applicableTypes,
      approved_scenario_ids: approvalIds,
      execution_outcomes: executionOutcomes,
    },
  }) : undefined;
  const exactDuplicates = validation?.exact_duplicate_groups.reduce((sum, group) => sum + Math.max(0, group.scenario_ids.length - 1), 0) ?? 0;
  const nearDuplicates = validation?.near_duplicate_groups.reduce((sum, group) => sum + Math.max(0, group.scenario_ids.length - 1), 0) ?? 0;
  const generatedIds = new Set(finalScenarios.map(item => item.scenario_id));
  const coveredReqs = validation?.coverage.covered_requirement_ids ?? [];
  const assertions = finalScenarios.flatMap(item => (metadata[item.scenario_id]?.assertions ?? []).map(assertion => qaBenchmarkAssertionId(item.scenario_id, assertion)));
  const expectedScenarioQuality = quality(fixture.expected_scenario_ids, [...generatedIds], generatedScenarios.length ? 'measured' : 'unavailable');
  const requirementQuality = quality(fixture.requirements.map((item: any) => item.requirement_id), coveredReqs, validation ? 'measured' : 'unavailable');
  const approvalQuality = quality(fixture.approved_scenario_ids, [...generatedIds].filter(id => fixture.approved_scenario_ids.includes(id)), 'measured');
  const assertionQuality = quality(fixture.expected_assertion_ids, assertions, finalScenarios.length ? 'measured' : 'unavailable');
  const executedQuality = quality(fixture.expected_assertion_ids, executedAssertions, executionStage.status === 'not_run' ? 'unavailable' : 'estimated');
  const mandatoryPresent = fixture.mandatory_evidence_ids.filter(id => selectedSet.has(id));
  const mandatoryPercent = fixture.mandatory_evidence_ids.length ? percent(mandatoryPresent.length, fixture.mandatory_evidence_ids.length) : 100;
  const criticalEvidence = fixture.scenarios.filter(item => fixture.expected_scenario_ids.includes(item.scenario.scenario_id)).flatMap(item => item.required_evidence_ids);
  const criticalEvidencePreserved = criticalEvidence.every(id => selectedSet.has(id) && !truncatedIds.includes(id));
  const failureCount = Object.values(stageMetrics).reduce((sum, stage) => sum + stage.failures, 0);
  const abstentionCount = fixtureAbstention && generatedScenarios.length === 0 ? 1 : 0;
  const rollOutEligible = mandatoryPercent === 100
    && expectedScenarioQuality.coverage_percent === 100
    && requirementQuality.coverage_percent === 100
    && approvalQuality.coverage_percent === 100
    && assertionQuality.coverage_percent === 100 && criticalEvidencePreserved
    && executionStage.status === 'measured' && executedQuality.coverage_percent === 100
    && failureCount === 0 && abstentionCount === 0;
  return {
    strategy,
    status: generationFailed ? (abstentionCount ? 'abstained' : 'failed') : 'completed',
    ...(selection.fallback_reason ? {fallback_reason: selection.fallback_reason} : {}),
    selected_evidence_ids: selectedIds,
    omitted_evidence_ids: allIds.filter(id => !selectedSet.has(id)),
    truncated_evidence_ids: truncatedIds,
    mandatory_evidence_retention_percent: mandatoryPercent,
    context_input_tokens: tokenMetric(pack.budget.aggregate_generator_input_tokens, pack.budget.aggregate_input_measurement_mode),
    exact_duplicates: exactDuplicates,
    near_duplicates: nearDuplicates,
    failure_count: failureCount,
    abstention_count: abstentionCount,
    expected_scenario_coverage: expectedScenarioQuality,
    requirement_coverage: requirementQuality,
    approval_coverage: approvalQuality,
    assertion_coverage: assertionQuality,
    executed_assertion_coverage: executedQuality,
    rollout_eligible: rollOutEligible,
    quality_preserved_vs_full_context: false,
    token_reduction_vs_full_context_percent: null,
    token_reduction_quality: 'unavailable', cost_savings_vs_full_context_percent: null, cost_savings_quality: 'unavailable',
    stages: stageMetrics,
  };
}

function failedStrategy(fixture: QaBenchmarkFixture, strategy: string, stages: Record<string, QaBenchmarkStageMetric>): QaBenchmarkStrategyReport {
  return {
    strategy: strategy as 'full_context' | 'lexical' | 'semantic' | 'decision', status: 'failed',
    selected_evidence_ids: [], omitted_evidence_ids: fixture.evidence.map(item => item.evidence_id), mandatory_evidence_retention_percent: 0,
    context_input_tokens: unavailable(), exact_duplicates: 0, near_duplicates: 0,
    failure_count: Math.max(1, Object.values(stages).reduce((sum, item) => sum + item.failures, 0)), abstention_count: 0,
    expected_scenario_coverage: quality(fixture.expected_scenario_ids, [], 'unavailable'),
    requirement_coverage: quality(fixture.requirements.map((item: any) => item.requirement_id), [], 'unavailable'),
    approval_coverage: quality(fixture.approved_scenario_ids, [], 'unavailable'),
    assertion_coverage: quality(fixture.expected_assertion_ids, [], 'unavailable'),
    executed_assertion_coverage: quality(fixture.expected_assertion_ids, [], 'unavailable'),
    truncated_evidence_ids: [], rollout_eligible: false, quality_preserved_vs_full_context: false,
    token_reduction_vs_full_context_percent: null, token_reduction_quality: 'unavailable',
    cost_savings_vs_full_context_percent: null, cost_savings_quality: 'unavailable', stages,
  };
}

function buildStrategyReport(input: {
  fixture: QaBenchmarkFixture; strategy: 'full_context'|'lexical'|'semantic'|'decision'; status: 'failed'|'abstained'; pack: ReturnType<typeof buildContextPacks>;
  selectedIds: string[]; allIds: string[]; truncatedIds: string[]; calls: MutableCall[]; stages: Record<string, QaBenchmarkStageMetric>; contextTokens: number; qualityScenarios: Scenario[]; executionAssertions: string[]; failureCount: number; abstentionCount: number; fallbackReason?: string; revisionUsed: boolean;
}): QaBenchmarkStrategyReport {
  const f = input.fixture;
  const selected = new Set(input.selectedIds);
  const mandatory = f.mandatory_evidence_ids;
  return {
    strategy: input.strategy, status: input.status, ...(input.fallbackReason ? {fallback_reason: input.fallbackReason} : {}),
    selected_evidence_ids: input.selectedIds, omitted_evidence_ids: input.allIds.filter(id => !selected.has(id)),
    truncated_evidence_ids: input.truncatedIds,
    mandatory_evidence_retention_percent: mandatory.length ? percent(mandatory.filter(id => selected.has(id)).length, mandatory.length) : 100,
    context_input_tokens: tokenMetric(input.contextTokens, input.pack.budget.aggregate_input_measurement_mode), exact_duplicates: 0, near_duplicates: 0,
    failure_count: input.failureCount, abstention_count: input.abstentionCount,
    expected_scenario_coverage: quality(f.expected_scenario_ids, input.qualityScenarios.map(item => item.scenario_id), 'unavailable'),
    requirement_coverage: quality(f.requirements.map((item: any) => item.requirement_id), [], 'unavailable'),
    approval_coverage: quality(f.approved_scenario_ids, [], 'unavailable'),
    assertion_coverage: quality(f.expected_assertion_ids, [], 'unavailable'),
    executed_assertion_coverage: quality(f.expected_assertion_ids, input.executionAssertions, 'unavailable'),
    rollout_eligible: false, quality_preserved_vs_full_context: false, token_reduction_vs_full_context_percent: null,
    token_reduction_quality: 'unavailable', cost_savings_vs_full_context_percent: null, cost_savings_quality: 'unavailable', stages: input.stages,
  };
}

async function retrieveFixtureLexically(fixture: QaBenchmarkFixture, now: () => number) {
  const project = fixture.project;
  const evidence = fixture.evidence as EvidenceChunk[];
  const chunks: QaRetrievalChunk[] = evidence.map(item => ({project, source_ref: item.source_ref, content: item.content}));
  const sourceProvider = new InMemoryQaSourceProvider(chunks);
  const lexical = new QaLexicalRetriever(sourceProvider, new InMemoryQaLexicalIndex(), {clock: () => new Date(0)});
  const start = now();
  const result = await lexical.retrieve({project, requirements: fixture.requirements as Requirement[], source_refs: evidence.map(item => item.source_ref)});
  if (!result.ok) throw new Error('Fixture lexical retrieval failed.');
  return {context: result.value, elapsed: Math.max(0, now() - start)};
}

function mapRetrievedEvidence(retrieved: readonly EvidenceChunk[], fixtureEvidence: readonly EvidenceChunk[]): EvidenceChunk[] {
  const map = new Map(fixtureEvidence.map(item => [`${item.source_ref.source_id}\u0000${item.source_ref.revision}`, item]));
  const result: EvidenceChunk[] = [];
  const seen = new Set<string>();
  for (const chunk of retrieved) {
    const refs = chunk.provenance.source_refs;
    for (const ref of refs) {
      const original = map.get(`${ref.source_id}\u0000${ref.revision}`);
      if (original && !seen.has(original.evidence_id)) {
        seen.add(original.evidence_id);
        result.push({...original, score: chunk.score, ranking_score: chunk.ranking_score, selection_reasons: chunk.selection_reasons});
      }
    }
  }
  return result;
}

function mergeBatches(packs: readonly ContextPack[], fixture: QaBenchmarkFixture, clock: () => Date): ContextPack {
  const evidence = [...new Map(packs.flatMap(pack => pack.evidence).map(item => [item.evidence_id, item])).values()];
  const refs = [...new Map([...fixture.requirements.flatMap((item: any) => item.source_refs), ...evidence.map(item => item.source_ref)].map((ref: SourceRef) => [`${ref.source_type}\u0000${ref.source_id}\u0000${ref.revision}`, ref])).values()];
  return ContextPackSchema.parse({
    project: fixture.project, created_at: clock().toISOString(), requirements: fixture.requirements,
    evidence, source_refs: refs.slice(0, 500), confidence: evidence.length ? Math.max(...evidence.map(item => item.confidence)) : 0,
    provenance: {method: 'derived', recorded_at: clock().toISOString(), source_refs: refs.slice(0, 100)},
  });
}

function makeGenerationRequest(fixture: QaBenchmarkFixture, clock: () => Date, requirementIds = (fixture.requirements as Requirement[]).map(item => item.requirement_id), idempotencySuffix = fixture.ticket_id) {
  return {
    contract_version: 1 as const, project: fixture.project,
    requirement_ids: requirementIds,
    source_refs: [...(fixture.requirements as Requirement[]).flatMap(item => item.source_refs), ...fixture.evidence.map(item => item.source_ref)].slice(0, 250),
    requested_by: 'qa22-benchmark', requested_at: clock().toISOString(), idempotency_key: `qa22:${idempotencySuffix}`,
    limits: {max_scenarios: 100, max_evidence_chunks: 500},
  };
}

function createFixtureGenerationPort(fixture: QaBenchmarkFixture): GenerationPort {
  return {
    async generate(input: GenerationPortInput): Promise<QaPortResult<GenerationOutput>> {
      const availableEvidence = new Set(input.context.evidence.map(item => item.evidence_id));
      const requestedRequirements = new Set(input.request.requirement_ids);
      const selectedIds = input.selected_scenarios?.map(item => item.scenario_id);
      const templates = fixture.scenarios.filter(item => (!selectedIds || selectedIds.includes(item.scenario.scenario_id)) && item.scenario.requirement_ids.every(id => requestedRequirements.has(id)));
      const scenarios = templates.filter(item => item.required_evidence_ids.every(id => availableEvidence.has(id))).map(item => input.selected_scenarios?.length && item.revised_scenario ? item.revised_scenario : item.scenario);
      if (scenarios.length === 0) return {ok: false, error: {code: 'generation_failed', message: 'Fixture generator abstained because no expected scenario had its required evidence.', retryable: false, provider: 'generation'}};
      return {ok: true, value: {scenario_set_revision: `fixture:${fixture.ticket_id}:${input.feedback ? 'revision' : 'initial'}`, scenarios, coverage: coverage(scenarios, input.request.requirement_ids)}};
    },
  };
}

function coverage(scenarios: readonly Scenario[], requested: readonly string[]): CoverageReport {
  const covered = new Set(scenarios.flatMap(item => item.requirement_ids));
  const coveredIds = requested.filter(id => covered.has(id));
  const uncoveredIds = requested.filter(id => !covered.has(id));
  return {total_requirements: requested.length, covered_requirement_ids: coveredIds, uncovered_requirement_ids: uncoveredIds, coverage_percent: percent(coveredIds.length, requested.length)};
}

function wrapGenerationProvider(provider: GenerationPort, calls: MutableCall[], counter: ContextPackTokenCounter, identity: QaBenchmarkProviderIdentity | undefined, now: () => number): GenerationPort {
  return {async generate(input) {
    const start = now();
    const request = JSON.stringify(input);
    let result: QaPortResult<GenerationOutput>;
    try { result = await provider.generate(input); } catch { result = {ok: false, error: {code: 'provider_unavailable', message: 'Generation provider failed.', retryable: true, provider: 'generation'}}; }
    const elapsed = Math.max(0, now() - start);
    const outputPayload = result.ok ? result.value : result.error;
    const tokenUsage = result.ok ? result.value.token_usage : undefined;
    const inputMetric = tokenUsage?.input_tokens !== undefined ? exact(tokenUsage.input_tokens) : estimate(counter, request);
    const outputMetric = tokenUsage?.output_tokens !== undefined ? exact(tokenUsage.output_tokens) : estimate(counter, JSON.stringify(outputPayload));
    const stage = input.feedback?.length ? 'revision' : 'generation';
    calls.push({category: stage, signature: callSignature(request), value: makeCall(stage, identity?.provider ?? 'injected-generation', identity?.model ?? 'unspecified', identity?.model_revision, inputMetric, outputMetric, request, JSON.stringify(outputPayload), elapsed, result.ok)});
    return result;
  }};
}

function wrapSemanticProviders(providers: QaBenchmarkProviders, calls: MutableCall[], counter: ContextPackTokenCounter, identity: {provider: string; model?: string; model_revision?: string}, now: () => number): {embedding?: EmbeddingPort; reranking?: RerankingPort} {
  return {
    ...(providers.embedding ? {embedding: {async embed(input) {
      const start = now(); let result;
      try {result = await providers.embedding!.embed(input);} catch {result = {ok: false as const, error: {code: 'provider_unavailable' as const, message: 'Embedding provider failed.', retryable: true, provider: 'retrieval' as const}};}
      const body = result.ok ? result.value : result.error;
      calls.push({category: 'selection_semantic', signature: callSignature(JSON.stringify(input)), value: makeCall('selection_semantic', identity.provider, identity.model ?? 'embedding', identity.model_revision ?? input.model_revision, estimate(counter, JSON.stringify(input)), estimate(counter, JSON.stringify(body)), JSON.stringify(input), JSON.stringify(body), now() - start, result.ok)});
      return result;
    }} as EmbeddingPort} : {}),
    ...(providers.reranking ? {reranking: {async rerank(input) {
      const start = now(); let result;
      try {result = await providers.reranking!.rerank(input);} catch {result = {ok: false as const, error: {code: 'provider_unavailable' as const, message: 'Reranking provider failed.', retryable: true, provider: 'retrieval' as const}};}
      const body = result.ok ? result.value : result.error;
      calls.push({category: 'selection_semantic', signature: callSignature(JSON.stringify(input)), value: makeCall('selection_semantic', identity.provider, identity.model ?? 'reranker', identity.model_revision ?? input.model_revision, estimate(counter, JSON.stringify(input)), estimate(counter, JSON.stringify(body)), JSON.stringify(input), JSON.stringify(body), now() - start, result.ok)});
      return result;
    }} as RerankingPort} : {}),
  };
}

function wrapDecisionProvider(provider: DecisionProvider, calls: MutableCall[], counter: ContextPackTokenCounter, identity: {provider: string; model?: string; model_revision?: string}, now: () => number): DecisionProvider {
  return {
    ...(provider.metadata ? {metadata: provider.metadata} : {}),
    async decide(input: DecisionProviderRequest) {
      const start = now(); let result;
      try {result = await provider.decide(input);} catch {result = {ok: false as const, error: {reason: 'provider_unavailable' as const, message: 'Decision provider failed.', retryable: true}};}
      const body = result.ok ? result.value : result.error;
      const usage = result.ok ? result.value.usage : undefined;
      calls.push({category: 'selection_decision', signature: callSignature(JSON.stringify(input)), value: makeCall('selection_decision', identity.provider, identity.model ?? 'decision', identity.model_revision, usage?.input_tokens === undefined ? estimate(counter, JSON.stringify(input)) : exact(usage.input_tokens), usage?.output_tokens === undefined ? estimate(counter, JSON.stringify(body)) : exact(usage.output_tokens), JSON.stringify(input), JSON.stringify(body), now() - start, result.ok)});
      return result;
    },
  };
}

function providerIdentity(providers: QaBenchmarkProviders, role: 'generation'|'semantic'|'decision'): QaBenchmarkProviderIdentity {
  const specified = providers.provider_identity?.[role];
  if (specified) return specified;
  if (role === 'decision' && providers.decision?.metadata) return providers.decision.metadata;
  const supplied = role === 'generation' ? Boolean(providers.generation) : role === 'semantic' ? Boolean(providers.embedding || providers.reranking) : Boolean(providers.decision);
  return {provider: supplied ? `injected-${role}` : 'fixture', model: role === 'generation' ? 'fixture-generator' : role === 'semantic' ? 'fixture-reranker' : 'fixture-decision', model_revision: role === 'semantic' ? providers.semantic_model_revision ?? 'fixture-semantic:v1' : 'fixture-v1'};
}

function metadataFor(fixture: QaBenchmarkFixture, scenarios: readonly Scenario[]): Record<string, Qa16ScenarioMetadata> {
  const templates = new Map(fixture.scenarios.map(item => [item.scenario.scenario_id, item]));
  return Object.fromEntries(scenarios.map(scenario => {
    const template = templates.get(scenario.scenario_id);
    const evidenceIds = scenario.evidence_ids ?? [];
    return [scenario.scenario_id, {
      test_type: scenario.test_type ?? 'functional',
      expected_behavior: template?.expected_behavior ?? {kind: 'visible', description: scenario.description || scenario.title},
      tags: scenario.tags ?? ['@qa22'], evidence_ids: evidenceIds,
      assertions: template?.assertions ?? scenario.steps.map((step, index) => `${scenario.scenario_id}:assertion-${index + 1}`),
    }];
  }));
}

function measureHostResponse(fixture: QaBenchmarkFixture, strategy: string, scenarios: readonly Scenario[], counter: ContextPackTokenCounter): QaBenchmarkStageMetric {
  const summaries = scenarios.slice(0, 25).map(item => ({scenario_id: item.scenario_id, revision: item.revision, title: item.title, summary: item.description.slice(0, 300), confidence: item.confidence}));
  const covered = new Set(scenarios.flatMap(item => item.requirement_ids));
  const coveredCount = fixture.requirements.filter((item: any) => covered.has(item.requirement_id)).length;
  const response = {
    contract_version: 1 as const, project: fixture.project, run_id: `qa22-${strategy}`, scenarios: summaries,
    coverage: {total_requirements: fixture.requirements.length, covered_count: coveredCount, uncovered_count: fixture.requirements.length - coveredCount, coverage_percent: percent(coveredCount, fixture.requirements.length)},
    summary: `QA-22 synthetic benchmark result for ${fixture.ticket_id}.`,
  };
  const validated = McpResultResponseSchema.parse(response);
  const json = JSON.stringify(validated);
  return {...emptyStage(scenarios.length ? 'measured' : 'not_run'), input_tokens: unavailable(), request_bytes: unavailable(), response_bytes: exact(Buffer.byteLength(json)), output_tokens: estimate(counter, json), tool_calls: unavailable(), browser_tool_calls: unavailable()};
}

function buildManualBaseline(fixture: QaBenchmarkFixture, trace: QaBenchmarkManualTrace | undefined) {
  const stages = Object.fromEntries(['host_context', 'retrieval', 'generation', 'revision', 'execution'].map(stage => [stage, trace ? traceStage(trace, stage as QaBenchmarkManualTrace['calls'][number]['stage']) : emptyStage('unavailable')])) as Record<QaBenchmarkManualTrace['calls'][number]['stage'], QaBenchmarkStageMetric>;
  return {
    available: Boolean(trace), stages,
    expected_scenario_coverage: trace?.expected_scenario_ids ? quality(fixture.expected_scenario_ids, trace.expected_scenario_ids, 'measured') : quality(fixture.expected_scenario_ids, [], 'unavailable'),
    approval_coverage: trace?.approved_scenario_ids ? quality(fixture.approved_scenario_ids, trace.approved_scenario_ids, 'measured') : quality(fixture.approved_scenario_ids, [], 'unavailable'),
    executed_assertion_coverage: trace?.executed_assertion_ids ? quality(fixture.expected_assertion_ids, trace.executed_assertion_ids, 'measured') : quality(fixture.expected_assertion_ids, [], 'unavailable'),
  };
}

function traceStage(trace: QaBenchmarkManualTrace, stage: QaBenchmarkManualTrace['calls'][number]['stage']): QaBenchmarkStageMetric {
  const items = trace.calls.filter(item => item.stage === stage);
  const sum = (key: 'input_tokens'|'output_tokens'|'latency_ms'|'tool_calls'|'browser_tool_calls'|'request_bytes'|'response_bytes') => sumTraceMetrics(items.map(item => item[key]).filter((value): value is NonNullable<typeof value> => Boolean(value)));
  const models = [...new Set(items.flatMap(item => item.model_revision ? [`${item.model ?? 'unknown'}@${item.model_revision}`] : item.model ? [item.model] : []))];
  const providerCalls = items.filter(item => stage === 'generation' || stage === 'revision' || item.provider || item.model || item.model_revision).length;
  return {
    status: items.length ? 'measured' : 'unavailable', provider_calls: providerCalls,
    retries: items.filter(item => item.retry === true).length, retries_known: items.length > 0 && items.every(item => item.retry !== undefined),
    failures: items.filter(item => item.status === 'failure').length, failures_known: items.length > 0 && items.every(item => item.status !== undefined),
    input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), latency_ms: sum('latency_ms'),
    request_bytes: sum('request_bytes'), response_bytes: sum('response_bytes'), local_compute_ms: unavailable(),
    tool_calls: sum('tool_calls'), browser_tool_calls: sum('browser_tool_calls'), model_versions: models, calls: [],
  };
}

function sumTraceMetrics(values: readonly {value: number; quality: 'exact'|'estimated'}[]): QaBenchmarkMeasurement {
  if (!values.length) return unavailable();
  return {value: values.reduce((sum, item) => sum + item.value, 0), quality: values.some(item => item.quality === 'estimated') ? 'estimated' : 'exact'};
}

function emptyStages(): Record<string, QaBenchmarkStageMetric> {
  return Object.fromEntries(STAGES.map(stage => [stage, emptyStage(stage === 'host_context' ? 'unavailable' : 'not_run')])) as Record<string, QaBenchmarkStageMetric>;
}
function unavailableStages(): Record<string, QaBenchmarkStageMetric> { return Object.fromEntries(STAGES.map(stage => [stage, emptyStage('unavailable')])) as Record<string, QaBenchmarkStageMetric>; }
function emptyStage(status: QaBenchmarkStageMetric['status']): QaBenchmarkStageMetric {
  return {status, provider_calls: 0, retries: 0, retries_known: false, failures: 0, failures_known: false, input_tokens: unavailable(), output_tokens: unavailable(), latency_ms: unavailable(), request_bytes: unavailable(), response_bytes: unavailable(), local_compute_ms: unavailable(), tool_calls: unavailable(), browser_tool_calls: unavailable(), model_versions: [], calls: []};
}
function aggregateCalls(category: MutableCall['category'], calls: readonly MutableCall[]): QaBenchmarkStageMetric {
  const matched = calls.filter(item => item.category === category).map(item => item.value);
  const failures = matched.filter(item => item.status === 'failure').length;
  return {
    ...emptyStage(matched.length ? failures === matched.length ? 'failed' : 'measured' : 'not_run'), provider_calls: matched.length, retries: duplicateSignatureCount(calls.filter(item => item.category === category)), retries_known: true,
    failures, failures_known: true,
    input_tokens: sumMeasurements(matched.map(item => item.input_tokens)), output_tokens: sumMeasurements(matched.map(item => item.output_tokens)),
    latency_ms: sumMeasurements(matched.map(item => item.latency_ms)), request_bytes: sumMeasurements(matched.map(item => item.request_bytes)), response_bytes: sumMeasurements(matched.map(item => item.response_bytes)),
    local_compute_ms: unavailable(), tool_calls: unavailable(), browser_tool_calls: unavailable(),
    model_versions: [...new Set(matched.flatMap(item => item.model_revision ? [`${item.model ?? item.provider}@${item.model_revision}`] : item.model ? [`${item.provider}:${item.model}`] : []))], calls: matched,
  };
}
function markProviderCallsFailed(calls: MutableCall[], startIndex: number, category: MutableCall['category']): void {
  if (startIndex < 0) return;
  for (const call of calls.slice(startIndex)) {
    if (call.category === category) call.value = {...call.value, status: 'failure'};
  }
}

function localStageMetric(status: QaBenchmarkStageMetric['status'], elapsed: number, calls: readonly MutableCall[]): QaBenchmarkStageMetric {
  return {...emptyStage(status), retries_known: true, failures_known: true, local_compute_ms: exact(Math.max(0, elapsed)), calls: calls.map(item => item.value), provider_calls: calls.length, failures: calls.filter(item => item.value.status === 'failure').length};
}
function addLocalCompute(stage: QaBenchmarkStageMetric, elapsed: number): QaBenchmarkStageMetric {
  return {...stage, local_compute_ms: stage.provider_calls ? estimated(elapsed) : exact(elapsed)};
}
function makeCall(stage: QaBenchmarkStageName, provider: string, model: string | undefined, revision: string | undefined, inputTokens: QaBenchmarkMeasurement, outputTokens: QaBenchmarkMeasurement, input: string, output: string, latency: number, success: boolean): QaBenchmarkCallMetric {
  return {stage, provider, ...(model ? {model} : {}), ...(revision ? {model_revision: revision} : {}), input_tokens: inputTokens, output_tokens: outputTokens, request_bytes: exact(Buffer.byteLength(input, 'utf8')), response_bytes: exact(Buffer.byteLength(output, 'utf8')), latency_ms: exact(Math.max(0, latency)), status: success ? 'success' : 'failure'};
}

function callSignature(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function duplicateSignatureCount(calls: readonly MutableCall[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const call of calls) {
    if (seen.has(call.signature)) duplicates += 1;
    else seen.add(call.signature);
  }
  return duplicates;
}

function sumMeasurements(values: readonly QaBenchmarkMeasurement[]): QaBenchmarkMeasurement {
  const present = values.filter(item => item.value !== null);
  if (!present.length) return unavailable();
  return {value: present.reduce((sum, item) => sum + item.value!, 0), quality: present.some(item => item.quality !== 'exact') ? 'estimated' : 'exact'};
}
function quality(expectedIds: readonly string[], actualIds: readonly string[], measure: 'measured'|'estimated'|'unavailable'): QaBenchmarkQualityMetric {
  const expected = [...new Set(expectedIds)];
  const actual = new Set(actualIds);
  const covered = expected.filter(id => actual.has(id));
  const missed = expected.filter(id => !actual.has(id));
  const qualityLevel = measure === 'unavailable' ? 'unavailable' : measure;
  return {expected_ids: expected, covered_ids: covered, missed_ids: missed, coverage_percent: measure === 'unavailable' ? 0 : percent(covered.length, expected.length), quality: qualityLevel};
}
function percent(part: number, whole: number): number { return whole === 0 ? 0 : Math.round(part * 10_000 / whole) / 100; }
function exact(value: number): QaBenchmarkMeasurement { return {value: Math.max(0, value), quality: 'exact'}; }
function estimated(value: number): QaBenchmarkMeasurement { return {value: Math.max(0, value), quality: 'estimated'}; }
function unavailable(): QaBenchmarkMeasurement { return {value: null, quality: 'unavailable'}; }
function estimate(counter: ContextPackTokenCounter, value: string): QaBenchmarkMeasurement {
  const measured = counter.measure(value);
  if (!Number.isSafeInteger(measured.tokens) || measured.tokens < 0) return unavailable();
  return tokenMetric(measured.tokens, measured.mode);
}
function tokenMetric(value: number, mode: 'exact'|'estimate'): QaBenchmarkMeasurement { return {value, quality: mode === 'exact' ? 'exact' : 'estimated'}; }
function numericMeasurement(value: number | undefined, fallback: TokenMeasurement): QaBenchmarkMeasurement {
  return value === undefined ? tokenMetric(fallback.tokens, fallback.mode) : exact(value);
}
export function qaBenchmarkAssertionId(scenarioId: string, assertion: string): string { return `${scenarioId}:${assertion.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 80)}`; }
function totalCostTokens(strategy: QaBenchmarkStrategyReport): QaBenchmarkMeasurement {
  const countedStages = [
    strategy.stages.selection_semantic, strategy.stages.selection_decision,
    strategy.stages.generation, strategy.stages.revision, strategy.stages.execution,
  ].filter((stage): stage is QaBenchmarkStageMetric => Boolean(stage));
  const providerTokenValues: QaBenchmarkMeasurement[] = [];
  for (const stage of countedStages) {
    if (stage.provider_calls > 0 && (stage.input_tokens.value === null || stage.output_tokens.value === null)) return unavailable();
    providerTokenValues.push(stage.input_tokens, stage.output_tokens);
  }
  const hostResponse = strategy.stages.host_context?.output_tokens;
  if (!hostResponse || hostResponse.value === null) return unavailable();
  const measured = [...providerTokenValues.filter(item => item.value !== null), hostResponse];
  return {
    value: measured.reduce((sum, item) => sum + item.value!, 0),
    quality: measured.some(item => item.quality !== 'exact') ? 'estimated' : 'exact',
  };
}
function savingsPercent(baseline: number, value: number | null): number | null { return value === null || baseline <= 0 ? null : Math.round((baseline - value) * 10_000 / baseline) / 100; }

function aggregateStrategies(tickets: readonly QaBenchmarkTicketReport[]) {
  return STRATEGIES.map(strategy => {
    const reports = tickets.flatMap(ticket => ticket.strategies.filter(item => item.strategy === strategy && item.status !== 'unavailable'));
    const mean = (values: readonly number[], qualityLevel: 'exact'|'estimated' = 'exact'): QaBenchmarkMeasurement => values.length ? {value: values.reduce((sum, item) => sum + item, 0) / values.length, quality: qualityLevel} : unavailable();
    const tokenQuality = (items: readonly QaBenchmarkMeasurement[]): 'exact'|'estimated' => items.some(item => item.quality !== 'exact') ? 'estimated' : 'exact';
    const contexts = reports.map(item => item.context_input_tokens).filter(item => item.value !== null);
    const generationStages = reports.map(item => item.stages.generation).filter((item): item is QaBenchmarkStageMetric => Boolean(item));
    const generationIn = generationStages.map(item => item.input_tokens).filter(item => item.value !== null);
    const generationOut = generationStages.map(item => item.output_tokens).filter(item => item.value !== null);
    const latency = generationStages.map(item => item.latency_ms).filter(item => item.value !== null);
    const coverageValues = reports.filter(item => item.expected_scenario_coverage.quality !== 'unavailable').map(item => item.expected_scenario_coverage.coverage_percent);
    const approvalValues = reports.filter(item => item.approval_coverage.quality !== 'unavailable').map(item => item.approval_coverage.coverage_percent);
    const assertionValues = reports.filter(item => item.assertion_coverage.quality !== 'unavailable').map(item => item.assertion_coverage.coverage_percent);
    const executedValues = reports.filter(item => item.executed_assertion_coverage.quality !== 'unavailable').map(item => item.executed_assertion_coverage.coverage_percent);
    const retention = reports.map(item => item.mandatory_evidence_retention_percent);
    const selectionStages = ['selection_semantic', 'selection_decision'] as const;
    const providerStages = ['selection_semantic', 'selection_decision', 'generation', 'revision', 'execution'] as const;
    const sumStage = (stages: readonly QaBenchmarkStageName[], key: keyof QaBenchmarkStageMetric): QaBenchmarkMeasurement => {
      const values: QaBenchmarkMeasurement[] = [];
      for (const report of reports) {
        for (const stageName of stages) {
          const stage = report.stages[stageName];
          if (!stage) return unavailable();
          const measurement = stage[key];
          if (typeof measurement !== 'object' || measurement === null || !('value' in measurement) || !('quality' in measurement)) continue;
          const metric = measurement as QaBenchmarkMeasurement;
          if (metric.value === null) {
            if (stage.provider_calls > 0 || stageName === 'host_context' && stage.status !== 'not_run') return unavailable();
            values.push(exact(0));
          } else values.push(metric);
        }
      }
      return sumMeasurements(values);
    };
    const allProviderStageMetrics = reports.flatMap(report => providerStages.map(name => report.stages[name]).filter((item): item is QaBenchmarkStageMetric => Boolean(item)));
    const totalCalls = allProviderStageMetrics.reduce((sum, item) => sum + item.provider_calls, 0);
    const totalRetries = allProviderStageMetrics.reduce((sum, item) => sum + item.retries, 0);
    const totalFailures = allProviderStageMetrics.reduce((sum, item) => sum + item.failures, 0);
    return {
      strategy, tickets: reports.length, completed: reports.filter(item => item.status === 'completed').length,
      failed: reports.filter(item => item.status === 'failed').length, abstained: reports.reduce((sum, item) => sum + item.abstention_count, 0),
      mean_context_input_tokens: mean(contexts.map(item => item.value!), tokenQuality(contexts)),
      mean_generation_input_tokens: mean(generationIn.map(item => item.value!), tokenQuality(generationIn)),
      mean_generation_output_tokens: mean(generationOut.map(item => item.value!), tokenQuality(generationOut)),
      mean_latency_ms: mean(latency.map(item => item.value!), tokenQuality(latency)),
      mean_expected_coverage_percent: mean(coverageValues), mandatory_evidence_retention_percent: mean(retention),
      mean_exact_duplicates: mean(reports.map(item => item.exact_duplicates)), mean_near_duplicates: mean(reports.map(item => item.near_duplicates)),
      mean_approval_coverage_percent: mean(approvalValues), mean_assertion_coverage_percent: mean(assertionValues),
      mean_executed_assertion_coverage_percent: mean(executedValues),
      mean_omitted_evidence_count: mean(reports.map(item => item.omitted_evidence_ids.length)),
      mean_truncated_evidence_count: mean(reports.map(item => item.truncated_evidence_ids.length)),
      total_provider_calls: totalCalls, total_provider_retries: totalRetries, total_provider_failures: totalFailures,
      total_selection_input_tokens: sumStage(selectionStages, 'input_tokens'),
      total_selection_output_tokens: sumStage(selectionStages, 'output_tokens'),
      total_generation_input_tokens: sumStage(['generation'], 'input_tokens'),
      total_generation_output_tokens: sumStage(['generation'], 'output_tokens'),
      total_revision_input_tokens: sumStage(['revision'], 'input_tokens'),
      total_revision_output_tokens: sumStage(['revision'], 'output_tokens'),
      total_execution_input_tokens: sumStage(['execution'], 'input_tokens'),
      total_execution_output_tokens: sumStage(['execution'], 'output_tokens'),
      total_host_response_tokens: sumStage(['host_context'], 'output_tokens'),
      total_host_response_bytes: sumStage(['host_context'], 'response_bytes'),
      total_local_retrieval_compute_ms: sumStage(['selection_lexical'], 'local_compute_ms'),
      total_local_semantic_compute_ms: sumStage(['selection_semantic'], 'local_compute_ms'),
      total_local_decision_compute_ms: sumStage(['selection_decision'], 'local_compute_ms'),
      rollout_eligible_tickets: reports.filter(item => item.rollout_eligible).length,
    };
  });
}

function qualityNotLower(candidate: QaBenchmarkStrategyReport, baseline: QaBenchmarkStrategyReport): boolean {
  const metrics: Array<keyof Pick<QaBenchmarkStrategyReport, 'expected_scenario_coverage'|'requirement_coverage'|'approval_coverage'|'assertion_coverage'|'executed_assertion_coverage'>> = [
    'expected_scenario_coverage', 'requirement_coverage', 'approval_coverage', 'assertion_coverage', 'executed_assertion_coverage',
  ];
  if (candidate.mandatory_evidence_retention_percent < 100) return false;
  return metrics.every(key => {
    const left = candidate[key];
    const right = baseline[key];
    if (right.quality === 'unavailable') return left.quality === 'unavailable' || left.coverage_percent >= right.coverage_percent;
    if (left.quality === 'unavailable') return false;
    return left.coverage_percent >= right.coverage_percent;
  });
}

function aggregateManual(tickets: readonly QaBenchmarkTicketReport[]) {
  const stages = ['host_context', 'retrieval', 'generation', 'revision', 'execution'] as const;
  const available = tickets.filter(ticket => ticket.manual_baseline.available);
  const combined = Object.fromEntries(stages.map(stage => {
    const source = available.map(ticket => ticket.manual_baseline.stages[stage]).filter((item): item is QaBenchmarkStageMetric => Boolean(item));
    const sumMetric = (key: keyof Pick<QaBenchmarkStageMetric, 'input_tokens'|'output_tokens'|'latency_ms'|'request_bytes'|'response_bytes'|'local_compute_ms'|'tool_calls'|'browser_tool_calls'>) => sumMeasurements(source.map(item => item[key]));
    return [stage, {
      ...emptyStage(source.some(item => item.status === 'measured') ? 'measured' : 'unavailable'),
      provider_calls: source.reduce((sum, item) => sum + item.provider_calls, 0),
      retries: source.reduce((sum, item) => sum + item.retries, 0),
      retries_known: source.length > 0 && source.every(item => item.retries_known),
      failures: source.reduce((sum, item) => sum + item.failures, 0),
      failures_known: source.length > 0 && source.every(item => item.failures_known),
      input_tokens: sumMetric('input_tokens'), output_tokens: sumMetric('output_tokens'), latency_ms: sumMetric('latency_ms'),
      request_bytes: sumMetric('request_bytes'), response_bytes: sumMetric('response_bytes'), local_compute_ms: sumMetric('local_compute_ms'),
      tool_calls: sumMetric('tool_calls'), browser_tool_calls: sumMetric('browser_tool_calls'),
      model_versions: [...new Set(source.flatMap(item => item.model_versions))],
    }];
  })) as Record<QaBenchmarkManualTrace['calls'][number]['stage'], QaBenchmarkStageMetric>;
  return {tickets: tickets.length, available_tickets: available.length, stages: combined};
}
