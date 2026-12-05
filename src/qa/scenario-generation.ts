import { createHash } from 'node:crypto';
import {
  ContextPackSchema,
  GenerationOutputSchema,
  QaFailureSchema,
  QaRunRequestSchema,
  ScenarioSchema,
  SourceRefSchema,
  type ContextPack,
  type GenerationOutput,
  type GenerationPort,
  type QaFailure,
  type QaGenerationDiagnostic,
  type QaPortResult,
  type QaReviewFeedback,
  type QaRunRequest,
  type Scenario,
} from './contracts/index.js';

const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_TIMEOUT_MS = 30_000;
type GeneratedScenario = GenerationOutput['scenarios'][number];

export type ScenarioGenerationConflict = {
  conflict_id: string;
  requirement_ids: readonly string[];
  message: string;
  source_refs?: readonly ContextPack['source_refs'][number][];
};

export type ScenarioGenerationInput = {
  request: QaRunRequest;
  context: ContextPack;
  instructions?: string;
  feedback?: readonly QaReviewFeedback[];
  selected_scenarios?: readonly Scenario[];
  /** Full current scenario set used to preserve unaffected scenarios during targeted regeneration. */
  current_scenarios?: readonly Scenario[];
  requirement_conflicts?: readonly ScenarioGenerationConflict[];
};

export type ScenarioGenerationOptions = {
  max_attempts?: number;
  timeout_ms?: number;
  max_output_tokens?: number;
};

export type ScenarioGenerationService = {
  generate(input: unknown): Promise<QaPortResult<GenerationOutput>>;
};

export function createScenarioGenerationService(
  provider: GenerationPort | undefined,
  options: ScenarioGenerationOptions = {},
): ScenarioGenerationService {
  const maxAttempts = options.max_attempts ?? DEFAULT_MAX_ATTEMPTS;
  const timeoutMs = options.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const maxOutputTokens = options.max_output_tokens;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw new Error('max_attempts must be an integer from 1 to 3');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new Error('timeout_ms must be an integer from 1 to 300000');
  if (maxOutputTokens !== undefined && (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 1_000_000_000)) throw new Error('max_output_tokens must be a positive integer');

  return {
    async generate(input: unknown): Promise<QaPortResult<GenerationOutput>> {
      const parsed = parseInput(input);
      if (!parsed.ok) return parsed;
      const preflight = preflightInput(parsed.value);
      if (!preflight.ok) return preflight;
      if (!provider) return blockedProviderFailure();

      const providerInput = freezeClone({
        request: parsed.value.request,
        context: parsed.value.context,
        ...(parsed.value.instructions ? { instructions: parsed.value.instructions } : {}),
        ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens }),
        ...(parsed.value.feedback?.length ? { feedback: parsed.value.feedback } : {}),
        ...(parsed.value.selected_scenarios?.length ? { selected_scenarios: parsed.value.selected_scenarios } : {}),
      });
      let lastFailure: QaFailure = failure('generation_failed', 'The generation provider returned an invalid result.', false);

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const result = await withTimeout(() => provider.generate(providerInput), timeoutMs);
          if (!result || typeof result !== 'object' || !('ok' in result)) {
            lastFailure = failure('generation_failed', 'The generation provider returned an invalid result.', attempt < maxAttempts);
          } else if (!result.ok) {
            const providerFailure = QaFailureSchema.safeParse(result.error);
            lastFailure = providerFailure.success
              ? { ...providerFailure.data, provider: providerFailure.data.provider ?? 'generation', retryable: attempt < maxAttempts && providerFailure.data.retryable }
              : failure('generation_failed', 'The generation provider returned an invalid failure.', attempt < maxAttempts);
          } else {
            const output = GenerationOutputSchema.safeParse(result.value);
            if (!output.success) {
              lastFailure = failure('generation_failed', 'The generation provider returned malformed scenario output.', attempt < maxAttempts);
            } else if (maxOutputTokens !== undefined && (output.data.token_usage?.output_tokens ?? 0) > maxOutputTokens) {
              lastFailure = failure('capacity_exceeded', 'Generated output exceeds the configured token budget.', false);
            } else {
              const validated = validateOutput(output.data, parsed.value);
              if (validated.ok) return validated;
              const validationError = validated as { ok: false; error: QaFailure };
              lastFailure = { ...validationError.error, retryable: attempt < maxAttempts && validationError.error.retryable };
            }
          }
        } catch (error) {
          lastFailure = error instanceof GenerationTimeoutError
            ? failure('provider_unavailable', 'The generation provider timed out.', attempt < maxAttempts, 1000)
            : failure('provider_unavailable', 'The generation provider request failed.', attempt < maxAttempts);
        }
        if (!lastFailure.retryable) return { ok: false, error: lastFailure };
      }
      return { ok: false, error: {...lastFailure, retryable: false} };
    },
  };
}

export function createProviderBlockedFailure(): QaFailure {
  return failure('provider_unavailable', 'No configured generation provider is available.', false);
}

function parseInput(input: unknown): QaPortResult<ScenarioGenerationInput> {
  if (!input || typeof input !== 'object') return { ok: false, error: failure('invalid_request', 'Scenario generation input is invalid.', false) };
  const value = input as Record<string, unknown>;
  const request = QaRunRequestSchema.safeParse(value.request);
  const context = ContextPackSchema.safeParse(value.context);
  if (!request.success || !context.success) return { ok: false, error: failure('invalid_request', 'Scenario generation input does not match QA-01.', false) };
  if (value.instructions !== undefined && (typeof value.instructions !== 'string' || value.instructions.length > 20_000)) return { ok: false, error: failure('invalid_request', 'Generator instructions are invalid.', false) };
  if (!Array.isArray(value.feedback) && value.feedback !== undefined) return { ok: false, error: failure('invalid_request', 'Generation feedback must be an array.', false) };
  if (!Array.isArray(value.selected_scenarios) && value.selected_scenarios !== undefined) return { ok: false, error: failure('invalid_request', 'Selected scenarios must be an array.', false) };
  if (!Array.isArray(value.current_scenarios) && value.current_scenarios !== undefined) return { ok: false, error: failure('invalid_request', 'Current scenarios must be an array.', false) };
  if (!Array.isArray(value.requirement_conflicts) && value.requirement_conflicts !== undefined) return { ok: false, error: failure('invalid_request', 'Requirement conflicts must be an array.', false) };
  const feedback = value.feedback as QaReviewFeedback[] | undefined;
  const selectedScenarios = value.selected_scenarios as Scenario[] | undefined;
  const currentScenarios = value.current_scenarios as Scenario[] | undefined;
  const conflicts = value.requirement_conflicts as ScenarioGenerationConflict[] | undefined;
  if (feedback && feedback.some(item => !isFeedback(item))) return { ok: false, error: failure('invalid_request', 'Generation feedback is invalid.', false) };
  if (selectedScenarios && selectedScenarios.some(item => !ScenarioSchema.safeParse(item).success)) return { ok: false, error: failure('invalid_request', 'A selected scenario is invalid.', false) };
  if (currentScenarios && currentScenarios.some(item => !ScenarioSchema.safeParse(item).success)) return { ok: false, error: failure('invalid_request', 'A current scenario is invalid.', false) };
  if (conflicts && conflicts.some(item => !isConflict(item))) return { ok: false, error: failure('invalid_request', 'A requirement conflict is invalid.', false) };
  if (feedback && hasDuplicateIds(feedback.map(item => item.scenario_id))) return { ok: false, error: failure('invalid_request', 'Generation feedback scenario IDs must be unique.', false) };
  if (selectedScenarios && hasDuplicateIds(selectedScenarios.map(item => item.scenario_id))) return { ok: false, error: failure('invalid_request', 'Selected scenario IDs must be unique.', false) };
  if (currentScenarios && hasDuplicateIds(currentScenarios.map(item => item.scenario_id))) return { ok: false, error: failure('invalid_request', 'Current scenario IDs must be unique.', false) };
  return {
    ok: true,
    value: {
      request: request.data,
      context: context.data,
      ...(typeof value.instructions === 'string' ? { instructions: value.instructions } : {}),
      ...(feedback ? { feedback } : {}),
      ...(selectedScenarios ? { selected_scenarios: selectedScenarios } : {}),
      ...(currentScenarios ? { current_scenarios: currentScenarios } : {}),
      ...(conflicts ? { requirement_conflicts: conflicts } : {}),
    },
  };
}

function preflightInput(input: ScenarioGenerationInput): QaPortResult<null> {
  if (!sameProject(input.request.project, input.context.project)) return { ok: false, error: failure('environment_mismatch', 'The request and context pack belong to different projects or environments.', false) };
  const requirementIds = new Set(input.context.requirements.map(item => item.requirement_id));
  const missing = input.request.requirement_ids.filter(id => !requirementIds.has(id));
  const diagnostics: QaGenerationDiagnostic[] = missing.map(id => diagnostic('question', `Clarify or provide requirement ${id} before generating scenarios.`, [id], [], []));
  for (const warning of input.context.warnings ?? []) {
    diagnostics.push(diagnostic('question', warning.message, [], [], warning.source_ref ? [warning.source_ref] : []));
  }
  for (const conflict of input.requirement_conflicts ?? []) {
    diagnostics.push(diagnostic('defect_candidate', conflict.message, [...conflict.requirement_ids], [], [...(conflict.source_refs ?? [])]));
  }
  if (diagnostics.length) {
    return { ok: false, error: failure('generation_failed', 'Generation is blocked until requirement and evidence issues are resolved.', false, undefined, diagnostics) };
  }
  const selectedIds = new Set((input.selected_scenarios ?? []).map(item => item.scenario_id));
  const feedbackIds = new Set((input.feedback ?? []).map(item => item.scenario_id));
  if (selectedIds.size !== feedbackIds.size || [...selectedIds].some(id => !feedbackIds.has(id))) {
    return { ok: false, error: failure('invalid_request', 'Targeted regeneration requires matching selected scenarios and feedback.', false) };
  }
  if (input.context.evidence.length > (input.request.limits?.max_evidence_chunks ?? 500)) {
    return { ok: false, error: failure('capacity_exceeded', 'The context pack exceeds the requested evidence limit.', false) };
  }
  if (input.current_scenarios) {
    const currentIds = new Set(input.current_scenarios.map(item => item.scenario_id));
    if (input.current_scenarios.some(item => !sameProject(item.project, input.request.project))) return { ok: false, error: failure('environment_mismatch', 'The current scenario set belongs to a different project or environment.', false) };
    for (const selectedId of selectedIds) {
      if (!currentIds.has(selectedId)) return { ok: false, error: failure('invalid_scenario', `Selected scenario ${selectedId} is not in the current scenario set.`, false) };
    }
  }
  if (input.selected_scenarios?.some(item => !sameProject(item.project, input.request.project))) return { ok: false, error: failure('environment_mismatch', 'A selected scenario belongs to a different project or environment.', false) };
  return { ok: true, value: null };
}

function validateOutput(output: GenerationOutput, input: ScenarioGenerationInput): QaPortResult<GenerationOutput> {
  const requested = new Set(input.request.requirement_ids);
  const requirements = new Set(input.context.requirements.map(item => item.requirement_id));
  const evidence = new Set(input.context.evidence.map(item => item.evidence_id));
  const knownSources = new Set(input.context.source_refs.map(sourceKey));
  for (const requirement of input.context.requirements) for (const source of requirement.source_refs) knownSources.add(sourceKey(source));
  for (const item of input.context.evidence) knownSources.add(sourceKey(item.source_ref));
  if (output.scenarios.length > (input.request.limits?.max_scenarios ?? 100)) return { ok: false, error: failure('capacity_exceeded', 'The generation provider returned too many scenarios.', false) };
  const scenarioIds = new Set<string>();
  const normalized: GeneratedScenario[] = [];
  for (const scenario of output.scenarios) {
    if (scenarioIds.has(scenario.scenario_id)) return invalidOutput('Scenario IDs must be unique.');
    scenarioIds.add(scenario.scenario_id);
    if (!sameProject(scenario.project, input.request.project)) return { ok: false, error: failure('environment_mismatch', 'Generated scenario belongs to a different project or environment.', false) };
    if (scenario.requirement_ids.some(id => !requested.has(id) || !requirements.has(id))) return { ok: false, error: failure('invalid_scenario', 'Generated scenario references an unknown or unrequested requirement.', false) };
    if (!scenario.tags?.length || !scenario.test_type) return invalidOutput('Generated scenarios must include tags and a test type.');
    if (input.context.evidence.length > 0 && !scenario.evidence_ids?.length) return invalidOutput('Generated scenarios must link their evidence IDs.');
    if (scenario.evidence_ids?.some(id => !evidence.has(id))) return { ok: false, error: failure('invalid_reference', 'Generated scenario references unknown evidence.', false) };
    if (scenario.source_refs.some(source => !knownSources.has(sourceKey(source)))) return { ok: false, error: failure('invalid_reference', 'Generated scenario references evidence outside the supplied context pack.', false) };
    if (scenario.provenance.source_refs.some(source => !knownSources.has(sourceKey(source)))) return { ok: false, error: failure('invalid_reference', 'Generated scenario provenance references evidence outside the supplied context pack.', false) };
    const keywords = scenario.steps.map(step => step.keyword);
    if (keywords.some(keyword => keyword === undefined) || !keywords.includes('given') || !keywords.includes('when') || !keywords.includes('then')) return invalidOutput('Generated scenarios must contain Given, When, and Then steps.');
    normalized.push(normalizeScenario(scenario));
  }

  const selectedIds = new Set((input.feedback ?? []).map(item => item.scenario_id));
  if (selectedIds.size) {
    const current = new Map((input.current_scenarios ?? input.selected_scenarios ?? []).map(item => [item.scenario_id, item]));
    if (output.scenarios.length !== selectedIds.size || output.scenarios.some(item => !selectedIds.has(item.scenario_id))) return invalidOutput('Targeted generation must return exactly the selected scenarios.');
    const providerCoverage = recomputeCoverage(normalized, input.request.requirement_ids);
    if (!sameCoverage(providerCoverage, output.coverage)) return invalidOutput('Generated coverage does not match the returned targeted scenarios.');
    const revised = normalized.map(item => {
      const previous = current.get(item.scenario_id);
      if (!previous) return item;
      return normalizeScenario({...item, revision: previous.revision + 1});
    });
    const merged = [...current.values()].map(item => revised.find(candidate => candidate.scenario_id === item.scenario_id) ?? mutableScenario(item));
    const coverage = recomputeCoverage(merged, input.request.requirement_ids);
    return { ok: true, value: { scenario_set_revision: nextScenarioSetRevision(input, merged), scenarios: merged, coverage, ...(output.token_usage ? { token_usage: output.token_usage } : {}) } };
  }

  const coverage = recomputeCoverage(normalized, input.request.requirement_ids);
  if (!sameCoverage(coverage, output.coverage)) return invalidOutput('Generated coverage does not match the scenario set.');
  return { ok: true, value: { ...output, scenarios: normalized, coverage } };
}

function normalizeScenario(scenario: Scenario | GeneratedScenario): GeneratedScenario {
  const content = {...scenario} as Record<string, unknown>;
  delete content.content_hash;
  delete content.revision;
  return {...scenario, content_hash: createHash('sha256').update(canonicalJson(content), 'utf8').digest('hex')} as GeneratedScenario;
}

function mutableScenario(scenario: Scenario): GeneratedScenario {
  return JSON.parse(JSON.stringify(scenario)) as GeneratedScenario;
}

function recomputeCoverage(scenarios: readonly Scenario[], requirementIds: readonly string[]) {
  const covered = new Set(scenarios.flatMap(scenario => scenario.requirement_ids));
  const coveredRequirementIds = requirementIds.filter(id => covered.has(id));
  const uncoveredRequirementIds = requirementIds.filter(id => !covered.has(id));
  const total = requirementIds.length;
  return {
    total_requirements: total,
    covered_requirement_ids: coveredRequirementIds,
    uncovered_requirement_ids: uncoveredRequirementIds,
    coverage_percent: total === 0 ? 0 : Math.round(coveredRequirementIds.length * 10_000 / total) / 100,
  };
}

function sameCoverage(left: GenerationOutput['coverage'], right: GenerationOutput['coverage']): boolean {
  return left.total_requirements === right.total_requirements
    && left.coverage_percent === right.coverage_percent
    && sameStringArray(left.covered_requirement_ids, right.covered_requirement_ids)
    && sameStringArray(left.uncovered_requirement_ids, right.uncovered_requirement_ids);
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function nextScenarioSetRevision(input: ScenarioGenerationInput, scenarios: readonly Scenario[]): string {
  const feedback = (input.feedback ?? []).map(item => `${item.scenario_id}:${item.comment}`).join('|');
  const material = `${input.request.idempotency_key}|${feedback}|${scenarios.map(item => `${item.scenario_id}:${item.revision}:${item.content_hash}`).join('|')}`;
  return `set:${createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 32)}`;
}

function diagnostic(kind: QaGenerationDiagnostic['kind'], message: string, requirementIds: readonly string[], evidenceIds: readonly string[], sourceRefs: readonly ContextPack['source_refs'][number][]): QaGenerationDiagnostic {
  const material = `${kind}|${message}|${requirementIds.join(',')}|${evidenceIds.join(',')}|${sourceRefs.map(sourceKey).join(',')}`;
  return {
    diagnostic_id: `${kind}-${createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 24)}`,
    kind,
    message: message.slice(0, 2000),
    requirement_ids: [...new Set(requirementIds)],
    evidence_ids: [...new Set(evidenceIds)],
    source_refs: [...sourceRefs],
  };
}

function failure(code: QaFailure['code'], message: string, retryable: boolean, retryAfterMs?: number, diagnostics?: readonly QaGenerationDiagnostic[]): QaFailure {
  return QaFailureSchema.parse({
    code, message: message.slice(0, 1000), retryable, provider: 'generation',
    ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }),
    ...(diagnostics?.length ? { diagnostics: diagnostics.slice(0, 100) } : {}),
  });
}

function blockedProviderFailure(): QaPortResult<GenerationOutput> {
  return { ok: false, error: failure('provider_unavailable', 'No configured generation provider is available.', false) };
}

function invalidOutput(message: string): QaPortResult<GenerationOutput> {
  return { ok: false, error: failure('generation_failed', message, true) };
}

function sourceKey(source: ContextPack['source_refs'][number]): string {
  return `${source.source_type}\u0000${source.source_id}\u0000${source.revision}`;
}

function sameProject(left: { project_id: string; environment_id: string }, right: { project_id: string; environment_id: string }): boolean {
  return left.project_id === right.project_id && left.environment_id === right.environment_id;
}

function isFeedback(value: unknown): value is QaReviewFeedback {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return isStableId(item.scenario_id) && typeof item.comment === 'string' && item.comment.length > 0 && item.comment.length <= 2000 && (item.requirement_id === undefined || isStableId(item.requirement_id));
}

function isConflict(value: unknown): value is ScenarioGenerationConflict {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return isStableId(item.conflict_id)
    && Array.isArray(item.requirement_ids)
    && item.requirement_ids.length <= 100
    && item.requirement_ids.every(isStableId)
    && typeof item.message === 'string'
    && item.message.length > 0
    && item.message.length <= 2000
    && (item.source_refs === undefined || Array.isArray(item.source_refs) && item.source_refs.length <= 100 && item.source_refs.every(source => SourceRefSchema.safeParse(source).success));
}

function isStableId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}

function hasDuplicateIds(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

function freezeClone<T>(value: T): T {
  const cloned = structuredClone(value);
  return deepFreeze(cloned);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GenerationTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([operation(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class GenerationTimeoutError extends Error {}
