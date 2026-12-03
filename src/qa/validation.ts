import { createHash } from 'node:crypto';

import {
  AstBuilder,
  GherkinClassicTokenMatcher,
  Parser,
} from '@cucumber/gherkin';
import { IdGenerator, type GherkinDocument } from '@cucumber/messages';
import {
  ContextPackSchema,
  CoverageReportSchema,
  QaProjectIdentitySchema,
  RequirementSchema,
  ScenarioSchema,
  type ContextPack,
  type CoverageReport,
  type QaProjectIdentity,
  type Requirement,
  type Scenario,
} from './contracts/index.js';

export const QA16_DEFAULT_MAX_NEAR_DUPLICATE_COMPARISONS = 500;
export const QA16_DEFAULT_MAX_REGENERATION_ATTEMPTS = 2;
export const QA16_DEFAULT_MAX_REGENERATION_REQUESTS = 25;

const DEFAULT_SUPPORTED_TEST_TYPES = [
  'accessibility',
  'api',
  'e2e',
  'functional',
  'integration',
  'performance',
  'regression',
  'security',
  'unit',
  'visual',
] as const;

const DEFAULT_SUPPORTED_EXPECTED_BEHAVIOR_KINDS = new Set([
  'error_shown',
  'not_visible',
  'record_created',
  'record_deleted',
  'record_updated',
  'request_fails',
  'request_succeeds',
  'state_equals',
  'text_equals',
  'url_equals',
  'value_equals',
  'visible',
]);

export type Qa16DiagnosticKind = 'syntax' | 'semantic' | 'deduplication' | 'coverage' | 'regeneration';
export type Qa16DiagnosticSeverity = 'error' | 'warning';
export type Qa16DiagnosticCode =
  | 'invalid_input'
  | 'invalid_context'
  | 'invalid_requirement'
  | 'invalid_scenario'
  | 'syntax_error'
  | 'duplicate_scenario_id'
  | 'project_mismatch'
  | 'unknown_requirement'
  | 'unknown_evidence'
  | 'missing_metadata'
  | 'missing_expected_behavior'
  | 'unsupported_expected_behavior'
  | 'missing_test_type'
  | 'unsupported_test_type'
  | 'test_type_not_applicable'
  | 'missing_evidence_ids'
  | 'invalid_tag'
  | 'duplicate_scenario'
  | 'near_duplicate_scenario'
  | 'near_duplicate_comparator_failed'
  | 'near_duplicate_comparison_limit'
  | 'uncovered_requirement'
  | 'partial_coverage'
  | 'excluded_coverage'
  | 'regeneration_budget_exhausted'
  | 'unknown_approved_scenario'
  | 'execution_without_approval';

export type Qa16Diagnostic = {
  code: Qa16DiagnosticCode;
  kind: Qa16DiagnosticKind;
  severity: Qa16DiagnosticSeverity;
  message: string;
  scenario_id?: string;
  requirement_id?: string;
};

export type Qa16ExpectedBehavior = string | {
  kind: string;
  description?: string;
};

/** Local projection of the richer metadata produced by QA-15. */
export type Qa16ScenarioMetadata = {
  test_type?: string;
  expected_behavior?: Qa16ExpectedBehavior;
  tags?: readonly string[];
  evidence_ids?: readonly string[];
  assertions?: readonly string[];
  assumptions?: readonly string[];
  setup?: readonly string[];
  cleanup?: readonly string[];
  /** Optional local hint when a scenario covers only part of a requirement. */
  coverage?: 'full' | 'partial';
  /** Optional zero-based acceptance-criteria indexes covered by this scenario. */
  covered_acceptance_criteria?: readonly number[];
};

export type Qa16ScenarioMetadataById = ReadonlyMap<string, Qa16ScenarioMetadata> | Readonly<Record<string, Qa16ScenarioMetadata>>;

export interface GherkinParser {
  parse(source: string): unknown;
}

/** Adapter around the maintained Cucumber Gherkin parser. */
export class CucumberGherkinParser implements GherkinParser {
  parse(source: string): GherkinDocument {
    const builder = new AstBuilder(IdGenerator.uuid());
    const parser = new Parser(builder, new GherkinClassicTokenMatcher());
    return parser.parse(source);
  }
}

export type Qa16GherkinParseResult =
  | { ok: true; document: unknown }
  | { ok: false; message: string };

export function parseGherkin(source: string, parser: GherkinParser = new CucumberGherkinParser()): Qa16GherkinParseResult {
  try {
    return { ok: true, document: parser.parse(source) };
  } catch (error: unknown) {
    return { ok: false, message: errorMessage(error) };
  }
}

export type Qa16StepKeyword = 'Given' | 'When' | 'Then' | 'And' | 'But';

export type Qa16RenderedStep = {
  step_id: string;
  keyword: Qa16StepKeyword;
  instruction: string;
};

export type Qa16RenderedScenario = {
  scenario_id: string;
  feature_name: string;
  title: string;
  gherkin: string;
  steps: readonly Qa16RenderedStep[];
  requirement_ids: readonly string[];
  content_signature: string;
  metadata?: Qa16ScenarioMetadata;
};

export type Qa16RenderOptions = {
  feature_name?: string;
  metadata?: Qa16ScenarioMetadata;
};

/** Render one QA-01 scenario into deterministic, parser-ready Gherkin. */
export function renderScenario(scenario: Scenario, options: Qa16RenderOptions = {}): Qa16RenderedScenario {
  const featureName = oneLine(options.feature_name ?? `QA scenarios for ${scenario.project.project_id}`);
  const title = oneLine(scenario.title);
  const tags = (options.metadata?.tags ?? []).map(normalizeTag);
  const steps = scenario.steps.map((step, index) => mapStep(step.step_id, step.instruction, index, scenario.steps.length));
  const lines = [`Feature: ${featureName}`];
  if (tags.length > 0) lines.push(`  ${tags.join(' ')}`);
  lines.push(`  Scenario: ${title}`);
  for (const descriptionLine of scenario.description.split(/\r?\n/u)) {
    const text = descriptionLine.trim();
    if (text) lines.push(`    # ${text}`);
  }
  for (const step of steps) lines.push(`    ${step.keyword} ${oneLine(step.instruction)}`);
  const gherkin = lines.join('\n');
  const contentSignature = stableSignature([
    normalizeText(gherkin),
    ...[...scenario.requirement_ids].sort(stableCompare),
  ]);
  return {
    scenario_id: scenario.scenario_id,
    feature_name: featureName,
    title,
    gherkin,
    steps,
    requirement_ids: [...scenario.requirement_ids],
    content_signature: contentSignature,
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
}

export interface ScenarioNearDuplicateComparator {
  compare(left: Qa16RenderedScenario, right: Qa16RenderedScenario): boolean | Promise<boolean>;
}

export type Qa16NearDuplicateComparator = ScenarioNearDuplicateComparator | ((left: Qa16RenderedScenario, right: Qa16RenderedScenario) => boolean | Promise<boolean>);

export type Qa16ExecutionState = 'passed' | 'failed' | 'blocked' | 'cancelled' | 'not_run';

export type Qa16ScenarioExecutionOutcome = {
  state: Qa16ExecutionState;
  assertion_count?: number;
  passed_assertion_count?: number;
};

export type Qa16ScenarioExecutionById = ReadonlyMap<string, Qa16ScenarioExecutionOutcome> | Readonly<Record<string, Qa16ScenarioExecutionOutcome>>;

export type Qa16ValidationOptions = {
  feature_name?: string;
  parser?: GherkinParser;
  near_duplicate_comparator?: Qa16NearDuplicateComparator;
  max_near_duplicate_comparisons?: number;
  max_regeneration_attempts?: number;
  regeneration_attempt?: number;
  max_regeneration_requests?: number;
  supported_test_types?: readonly string[];
  supported_expected_behavior_kinds?: readonly string[];
  applicable_test_types_by_requirement?: Readonly<Record<string, readonly string[]>>;
  approved_scenario_ids?: readonly string[];
  execution_outcomes?: Qa16ScenarioExecutionById;
};

export type Qa16ValidationRequest = {
  project: QaProjectIdentity;
  context: ContextPack;
  requirements?: readonly Requirement[];
  scenarios: readonly Scenario[];
  metadata?: Qa16ScenarioMetadataById;
  options?: Qa16ValidationOptions;
};

export type Qa16DuplicateGroup = {
  kind: 'exact' | 'near';
  canonical_scenario_id: string;
  scenario_ids: readonly string[];
};

export type Qa16Lifecycle = {
  generated: boolean;
  approved: boolean;
  executed: boolean;
  passing: boolean;
  execution_state: Qa16ExecutionState | 'NOT_RUN';
};

export type Qa16CoverageStatus = 'covered' | 'partial' | 'uncovered';
export type Qa16CoverageClassification = Qa16CoverageStatus | 'duplicate' | 'excluded';

export type Qa16CoverageEntry = {
  requirement_id: string;
  status: Qa16CoverageClassification;
  coverage_status: Qa16CoverageStatus;
  lifecycle: Qa16Lifecycle;
  scenario_ids: readonly string[];
  valid_scenario_ids: readonly string[];
  duplicate_scenario_ids: readonly string[];
  excluded_scenario_ids: readonly string[];
};

export type Qa16CoverageMatrix = {
  entries: readonly Qa16CoverageEntry[];
  covered_requirement_ids: readonly string[];
  partial_requirement_ids: readonly string[];
  uncovered_requirement_ids: readonly string[];
  duplicate_requirement_ids: readonly string[];
  excluded_requirement_ids: readonly string[];
};

export type Qa16ScenarioValidation = {
  scenario_id: string;
  syntax_valid: boolean;
  semantic_valid: boolean;
  exact_duplicate: boolean;
  exact_canonical: boolean;
  near_duplicate: boolean;
  lifecycle: Qa16Lifecycle;
  excluded_reasons: readonly Qa16DiagnosticCode[];
  rendered?: Qa16RenderedScenario;
};

export type Qa16RegenerationReason = Qa16DiagnosticCode;

export type Qa16RegenerationRequest = {
  request_id: string;
  requirement_ids: readonly string[];
  scenario_ids: readonly string[];
  reasons: readonly Qa16RegenerationReason[];
  attempt: number;
  max_attempts: number;
};

export type Qa16ValidationResult = {
  valid: boolean;
  syntax_valid: boolean;
  diagnostics: readonly Qa16Diagnostic[];
  rendered_scenarios: readonly Qa16RenderedScenario[];
  scenario_validations: readonly Qa16ScenarioValidation[];
  exact_duplicate_groups: readonly Qa16DuplicateGroup[];
  near_duplicate_groups: readonly Qa16DuplicateGroup[];
  coverage: Qa16CoverageMatrix;
  coverage_report: CoverageReport;
  regeneration_requests: readonly Qa16RegenerationRequest[];
};

type ScenarioRecord = {
  scenario: Scenario;
  rendered: Qa16RenderedScenario;
  syntax_valid: boolean;
  semantic_valid: boolean;
  excluded_reasons: Qa16DiagnosticCode[];
  metadata?: Qa16ScenarioMetadata;
};

/**
 * Validate QA-01 scenarios without mutating or expanding the QA-01 contracts.
 * The caller owns any regeneration request and no provider is invoked here.
 */
export async function validateQa16(input: Qa16ValidationRequest): Promise<Qa16ValidationResult> {
  const diagnostics: Qa16Diagnostic[] = [];
  const options = input.options ?? {};
  const contextResult = ContextPackSchema.safeParse(input.context);
  const projectResult = QaProjectIdentitySchema.safeParse(input.project);
  const suppliedRequirements = input.requirements ?? input.context.requirements;
  const requirementResults = suppliedRequirements.map(requirement => RequirementSchema.safeParse(requirement));
  const validRequirements = requirementResults.flatMap(result => result.success ? [result.data] : []);

  if (!projectResult.success) {
    diagnostics.push(errorDiagnostic('semantic', 'invalid_input', 'The active QA project identity is invalid.'));
  }
  if (!contextResult.success) {
    diagnostics.push(errorDiagnostic('semantic', 'invalid_context', 'The QA context pack is invalid and cannot be used for coverage validation.'));
  }
  requirementResults.forEach((result, index) => {
    if (!result.success) diagnostics.push(errorDiagnostic('semantic', 'invalid_requirement', `Requirement at index ${index} is invalid.`));
  });

  const project = projectResult.success ? projectResult.data : input.project;
  const evidenceIds = new Set(contextResult.success ? contextResult.data.evidence.map(item => item.evidence_id) : []);
  const evidenceSourceIds = new Set(contextResult.success ? contextResult.data.evidence.map(item => item.source_ref.source_id) : []);
  if (contextResult.success && !sameProject(contextResult.data.project, project)) {
    diagnostics.push(errorDiagnostic('semantic', 'project_mismatch', 'The QA context pack belongs to a different project or environment.'));
  }
  const requirements = uniqueRequirements(validRequirements, diagnostics);
  const requirementIds = new Set(requirements.map(requirement => requirement.requirement_id));
  const metadata = input.metadata;
  const records: ScenarioRecord[] = [];
  const scenarioIds = new Set<string>();

  input.scenarios.forEach((rawScenario, index) => {
    const parsed = ScenarioSchema.safeParse(rawScenario);
    if (!parsed.success) {
      diagnostics.push(errorDiagnostic('semantic', 'invalid_scenario', `Scenario at index ${index} is invalid.`));
      return;
    }
    const scenario = parsed.data;
    const scenarioMetadata = getMetadata(metadata, scenario.scenario_id);
    const rendered = renderScenario(scenario, { feature_name: options.feature_name, metadata: scenarioMetadata });
    const parseResult = parseGherkin(rendered.gherkin, options.parser);
    const excludedReasons: Qa16DiagnosticCode[] = [];
    let semanticValid = true;

    if (scenarioIds.has(scenario.scenario_id)) {
      diagnostics.push(errorDiagnostic('semantic', 'duplicate_scenario_id', `Scenario ID ${scenario.scenario_id} is repeated.`, scenario.scenario_id));
      semanticValid = false;
      excludedReasons.push('duplicate_scenario_id');
    }
    scenarioIds.add(scenario.scenario_id);

    if (!sameProject(scenario.project, project)) {
      diagnostics.push(errorDiagnostic('semantic', 'project_mismatch', `Scenario ${scenario.scenario_id} belongs to a different project or environment.`, scenario.scenario_id));
      semanticValid = false;
      excludedReasons.push('project_mismatch');
    }
    for (const requirementId of scenario.requirement_ids) {
      if (!requirementIds.has(requirementId)) {
        diagnostics.push(errorDiagnostic('semantic', 'unknown_requirement', `Scenario ${scenario.scenario_id} references unknown requirement ${requirementId}.`, scenario.scenario_id, requirementId));
        semanticValid = false;
        excludedReasons.push('unknown_requirement');
      }
    }
    for (const sourceRef of scenario.source_refs) {
      if (sourceRef.source_type === 'observed_evidence' && !evidenceIds.has(sourceRef.source_id) && !evidenceSourceIds.has(sourceRef.source_id)) {
        diagnostics.push(errorDiagnostic('semantic', 'unknown_evidence', `Scenario ${scenario.scenario_id} references unknown observed evidence ${sourceRef.source_id}.`, scenario.scenario_id));
        semanticValid = false;
        excludedReasons.push('unknown_evidence');
      }
    }
    if (!parseResult.ok) {
      diagnostics.push(errorDiagnostic('syntax', 'syntax_error', `Scenario ${scenario.scenario_id} is not valid Gherkin: ${parseResult.message}`, scenario.scenario_id));
      semanticValid = false;
      excludedReasons.push('syntax_error');
    }
    if (!scenarioMetadata) {
      diagnostics.push(errorDiagnostic('semantic', 'missing_metadata', `Scenario ${scenario.scenario_id} has no QA-15 metadata projection.`, scenario.scenario_id));
      semanticValid = false;
      excludedReasons.push('missing_metadata');
    } else {
      const metadataValidation = validateMetadata(scenario, scenarioMetadata, evidenceIds, options, requirements);
      for (const diagnostic of metadataValidation.diagnostics) diagnostics.push(diagnostic);
      if (!metadataValidation.valid) {
        semanticValid = false;
        excludedReasons.push(...metadataValidation.reasons);
      }
    }

    records.push({
      scenario,
      rendered,
      syntax_valid: parseResult.ok,
      semantic_valid: semanticValid,
      excluded_reasons: uniqueCodes(excludedReasons),
      ...(scenarioMetadata ? { metadata: scenarioMetadata } : {}),
    });
  });

  const exactDuplicateGroups = buildExactDuplicateGroups(records);
  const exactDuplicateIds = new Set(exactDuplicateGroups.flatMap(group => group.scenario_ids));
  const exactCanonicalIds = new Set(exactDuplicateGroups.map(group => group.canonical_scenario_id));
  for (const group of exactDuplicateGroups) {
    for (const scenarioId of group.scenario_ids) {
      if (scenarioId === group.canonical_scenario_id) continue;
      diagnostics.push(warningDiagnostic('deduplication', 'duplicate_scenario', `Scenario ${scenarioId} is an exact duplicate of canonical scenario ${group.canonical_scenario_id}.`, scenarioId));
    }
  }

  const nearDuplicateGroups = await buildNearDuplicateGroups(records, exactDuplicateGroups, options, diagnostics);
  for (const group of nearDuplicateGroups) {
    diagnostics.push(warningDiagnostic('deduplication', 'near_duplicate_scenario', `Scenarios ${group.scenario_ids.join(', ')} are near duplicates; canonical scenario is ${group.canonical_scenario_id}.`, group.canonical_scenario_id));
  }
  const nearDuplicateIds = new Set(nearDuplicateGroups.flatMap(group => group.scenario_ids));

  const scenarioValidations = records.map(record => {
    const approved = new Set(options.approved_scenario_ids ?? []).has(record.scenario.scenario_id);
    const outcome = getExecutionOutcome(options.execution_outcomes, record.scenario.scenario_id);
    const lifecycle = scenarioLifecycle(record, approved, outcome);
    return {
      scenario_id: record.scenario.scenario_id,
      syntax_valid: record.syntax_valid,
      semantic_valid: record.semantic_valid,
      exact_duplicate: exactDuplicateIds.has(record.scenario.scenario_id),
      exact_canonical: !exactDuplicateIds.has(record.scenario.scenario_id) || exactCanonicalIds.has(record.scenario.scenario_id),
      near_duplicate: nearDuplicateIds.has(record.scenario.scenario_id),
      lifecycle,
      excluded_reasons: record.excluded_reasons,
      rendered: record.rendered,
    } satisfies Qa16ScenarioValidation;
  });

  for (const approvedScenarioId of options.approved_scenario_ids ?? []) {
    if (!scenarioIds.has(approvedScenarioId)) diagnostics.push(errorDiagnostic('semantic', 'unknown_approved_scenario', `Approval references unknown scenario ${approvedScenarioId}.`, approvedScenarioId));
  }
  for (const [scenarioId, outcome] of executionEntries(options.execution_outcomes)) {
    if (!scenarioIds.has(scenarioId)) continue;
    if (!new Set(options.approved_scenario_ids ?? []).has(scenarioId) && outcome.state !== 'not_run') {
      diagnostics.push(warningDiagnostic('semantic', 'execution_without_approval', `Execution outcome for unapproved scenario ${scenarioId} is ignored and remains NOT_RUN.`, scenarioId));
    }
  }

  const coverage = buildCoverageMatrix(requirements, records, exactDuplicateIds, exactCanonicalIds, diagnostics, options);
  const coverageReport = toCoverageReport(coverage, requirements.length);
  const regenerationRequests = buildRegenerationRequests(diagnostics, coverage, options);
  const syntaxValid = records.every(record => record.syntax_valid) && !diagnostics.some(item => item.kind === 'syntax' && item.severity === 'error');
  const valid = diagnostics.every(item => item.severity !== 'error');

  return {
    valid,
    syntax_valid: syntaxValid,
    diagnostics,
    rendered_scenarios: records.map(record => record.rendered),
    scenario_validations: scenarioValidations,
    exact_duplicate_groups: exactDuplicateGroups,
    near_duplicate_groups: nearDuplicateGroups,
    coverage,
    coverage_report: coverageReport,
    regeneration_requests: regenerationRequests,
  };
}

function validateMetadata(
  scenario: Scenario,
  metadata: Qa16ScenarioMetadata,
  evidenceIds: ReadonlySet<string>,
  options: Qa16ValidationOptions,
  requirements: readonly Requirement[],
): { valid: boolean; diagnostics: Qa16Diagnostic[]; reasons: Qa16DiagnosticCode[] } {
  const diagnostics: Qa16Diagnostic[] = [];
  const reasons: Qa16DiagnosticCode[] = [];
  let valid = true;
  if (!metadata.expected_behavior) {
    diagnostics.push(errorDiagnostic('semantic', 'missing_expected_behavior', `Scenario ${scenario.scenario_id} is missing expected behavior.`, scenario.scenario_id));
    valid = false;
    reasons.push('missing_expected_behavior');
  } else if (typeof metadata.expected_behavior !== 'string') {
    const supported = new Set(options.supported_expected_behavior_kinds ?? DEFAULT_SUPPORTED_EXPECTED_BEHAVIOR_KINDS);
    if (!supported.has(metadata.expected_behavior.kind)) {
      diagnostics.push(errorDiagnostic('semantic', 'unsupported_expected_behavior', `Scenario ${scenario.scenario_id} uses unsupported expected behavior kind ${metadata.expected_behavior.kind}.`, scenario.scenario_id));
      valid = false;
      reasons.push('unsupported_expected_behavior');
    }
    if (!metadata.expected_behavior.description?.trim()) {
      diagnostics.push(errorDiagnostic('semantic', 'missing_expected_behavior', `Scenario ${scenario.scenario_id} has no expected behavior description.`, scenario.scenario_id));
      valid = false;
      reasons.push('missing_expected_behavior');
    }
  }
  if (!metadata.test_type?.trim()) {
    diagnostics.push(errorDiagnostic('semantic', 'missing_test_type', `Scenario ${scenario.scenario_id} is missing test type metadata.`, scenario.scenario_id));
    valid = false;
    reasons.push('missing_test_type');
  } else {
    const supported = new Set(options.supported_test_types ?? DEFAULT_SUPPORTED_TEST_TYPES);
    if (!supported.has(metadata.test_type)) {
      diagnostics.push(errorDiagnostic('semantic', 'unsupported_test_type', `Scenario ${scenario.scenario_id} uses unsupported test type ${metadata.test_type}.`, scenario.scenario_id));
      valid = false;
      reasons.push('unsupported_test_type');
    }
    for (const requirementId of scenario.requirement_ids) {
      const applicable = options.applicable_test_types_by_requirement?.[requirementId];
      if (applicable && !applicable.includes(metadata.test_type)) {
        diagnostics.push(errorDiagnostic('semantic', 'test_type_not_applicable', `Test type ${metadata.test_type} is not applicable to requirement ${requirementId}.`, scenario.scenario_id, requirementId));
        valid = false;
        reasons.push('test_type_not_applicable');
      }
    }
  }
  if (!metadata.evidence_ids || metadata.evidence_ids.length === 0) {
    diagnostics.push(errorDiagnostic('semantic', 'missing_evidence_ids', `Scenario ${scenario.scenario_id} has no evidence IDs.`, scenario.scenario_id));
    valid = false;
    reasons.push('missing_evidence_ids');
  } else {
    for (const evidenceId of metadata.evidence_ids) {
      if (!evidenceIds.has(evidenceId)) {
        diagnostics.push(errorDiagnostic('semantic', 'unknown_evidence', `Scenario ${scenario.scenario_id} references unknown evidence ${evidenceId}.`, scenario.scenario_id));
        valid = false;
        reasons.push('unknown_evidence');
      }
    }
  }
  for (const tag of metadata.tags ?? []) {
    if (!/^@[A-Za-z0-9_.:-]+$/u.test(normalizeTag(tag))) {
      diagnostics.push(errorDiagnostic('semantic', 'invalid_tag', `Scenario ${scenario.scenario_id} has an invalid tag ${tag}.`, scenario.scenario_id));
      valid = false;
      reasons.push('invalid_tag');
    }
  }
  for (const requirementId of scenario.requirement_ids) {
    const requirement = requirements.find(item => item.requirement_id === requirementId);
    if (!requirement) continue;
    const coveredCriteria = metadata.covered_acceptance_criteria;
    if (coveredCriteria && coveredCriteria.some(index => index < 0 || index >= requirement.acceptance_criteria.length)) {
      diagnostics.push(errorDiagnostic('semantic', 'invalid_input', `Scenario ${scenario.scenario_id} references an acceptance criterion outside requirement ${requirementId}.`, scenario.scenario_id, requirementId));
      valid = false;
      reasons.push('invalid_input');
    }
  }
  return { valid, diagnostics, reasons: uniqueCodes(reasons) };
}

function buildExactDuplicateGroups(records: readonly ScenarioRecord[]): Qa16DuplicateGroup[] {
  const groups = new Map<string, ScenarioRecord[]>();
  for (const record of records) {
    const group = groups.get(record.rendered.content_signature) ?? [];
    group.push(record);
    groups.set(record.rendered.content_signature, group);
  }
  return [...groups.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([, group]) => {
      const scenarioIds = group.map(record => record.scenario.scenario_id).sort(stableCompare);
      return {
        kind: 'exact' as const,
        canonical_scenario_id: scenarioIds[0]!,
        scenario_ids: scenarioIds,
      };
    })
    .sort((left, right) => stableCompare(left.canonical_scenario_id, right.canonical_scenario_id));
}

async function buildNearDuplicateGroups(
  records: readonly ScenarioRecord[],
  exactGroups: readonly Qa16DuplicateGroup[],
  options: Qa16ValidationOptions,
  diagnostics: Qa16Diagnostic[],
): Promise<Qa16DuplicateGroup[]> {
  const comparator = options.near_duplicate_comparator;
  if (!comparator) return [];
  const exactSignatures = new Set(exactGroups.flatMap(group => group.scenario_ids));
  const candidates = [...records]
    .filter(record => record.syntax_valid && !exactSignatures.has(record.scenario.scenario_id))
    .sort((left, right) => stableCompare(left.scenario.scenario_id, right.scenario.scenario_id));
  const maxComparisons = Math.max(0, options.max_near_duplicate_comparisons ?? QA16_DEFAULT_MAX_NEAR_DUPLICATE_COMPARISONS);
  const parent = new Map<string, string>();
  for (const record of candidates) parent.set(record.scenario.scenario_id, record.scenario.scenario_id);
  let comparisons = 0;
  for (let leftIndex = 0; leftIndex < candidates.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < candidates.length; rightIndex += 1) {
      if (comparisons >= maxComparisons) {
        diagnostics.push(warningDiagnostic('deduplication', 'near_duplicate_comparison_limit', `Near-duplicate comparison limit ${maxComparisons} reached; remaining pairs were not compared.`));
        return nearGroups(parent);
      }
      comparisons += 1;
      const left = candidates[leftIndex]!;
      const right = candidates[rightIndex]!;
      try {
        const isNear = typeof comparator === 'function'
          ? await comparator(left.rendered, right.rendered)
          : await comparator.compare(left.rendered, right.rendered);
        if (isNear) union(parent, left.scenario.scenario_id, right.scenario.scenario_id);
      } catch (error: unknown) {
        diagnostics.push(warningDiagnostic('deduplication', 'near_duplicate_comparator_failed', `Near-duplicate comparator failed for ${left.scenario.scenario_id} and ${right.scenario.scenario_id}: ${errorMessage(error)}`, left.scenario.scenario_id));
      }
    }
  }
  return nearGroups(parent);
}

function buildCoverageMatrix(
  requirements: readonly Requirement[],
  records: readonly ScenarioRecord[],
  exactDuplicateIds: ReadonlySet<string>,
  exactCanonicalIds: ReadonlySet<string>,
  diagnostics: Qa16Diagnostic[],
  options: Qa16ValidationOptions,
): Qa16CoverageMatrix {
  const approved = new Set(options.approved_scenario_ids ?? []);
  const entries = requirements.map(requirement => {
    const links = records.filter(record => record.scenario.requirement_ids.includes(requirement.requirement_id));
    const valid = links.filter(record => record.semantic_valid && record.syntax_valid && (!exactDuplicateIds.has(record.scenario.scenario_id) || exactCanonicalIds.has(record.scenario.scenario_id)));
    const duplicates = links.filter(record => exactDuplicateIds.has(record.scenario.scenario_id) && !exactCanonicalIds.has(record.scenario.scenario_id));
    const excluded = links.filter(record => !record.semantic_valid || !record.syntax_valid);
    const validHasPartialMetadata = valid.some(record => record.metadata?.coverage === 'partial' || (record.metadata?.covered_acceptance_criteria !== undefined && record.metadata.covered_acceptance_criteria.length < requirement.acceptance_criteria.length));
    const coverageStatus: Qa16CoverageStatus = valid.length === 0 ? 'uncovered' : validHasPartialMetadata ? 'partial' : 'covered';
    const status: Qa16CoverageClassification = links.length === 0
      ? 'uncovered'
      : valid.length === 0
        ? (excluded.length > 0 ? 'excluded' : 'duplicate')
        : excluded.length > 0 || duplicates.length > 0 || validHasPartialMetadata
          ? (duplicates.length > 0 && excluded.length === 0 && !validHasPartialMetadata ? 'duplicate' : 'partial')
          : 'covered';
    const lifecycleRecords = links.filter(record => approved.has(record.scenario.scenario_id));
    const outcomes = lifecycleRecords.map(record => getExecutionOutcome(options.execution_outcomes, record.scenario.scenario_id)).filter((outcome): outcome is Qa16ScenarioExecutionOutcome => outcome !== undefined && outcome.state !== 'not_run');
    const passing = lifecycleRecords.some(record => record.semantic_valid && isPassing(getExecutionOutcome(options.execution_outcomes, record.scenario.scenario_id)));
    const executionState = resolveExecutionState(lifecycleRecords, options.execution_outcomes, approved);
    const lifecycle: Qa16Lifecycle = {
      generated: links.length > 0,
      approved: lifecycleRecords.length > 0,
      executed: outcomes.length > 0,
      passing,
      execution_state: executionState,
    };
    if (status === 'uncovered') diagnostics.push(warningDiagnostic('coverage', 'uncovered_requirement', `Requirement ${requirement.requirement_id} has no generated scenario coverage.`, undefined, requirement.requirement_id));
    if (status === 'partial') diagnostics.push(warningDiagnostic('coverage', 'partial_coverage', `Requirement ${requirement.requirement_id} has only partial or conflicted scenario coverage.`, undefined, requirement.requirement_id));
    if (status === 'excluded') diagnostics.push(warningDiagnostic('coverage', 'excluded_coverage', `Requirement ${requirement.requirement_id} has generated scenarios, but all are excluded from passing coverage.`, undefined, requirement.requirement_id));
    return {
      requirement_id: requirement.requirement_id,
      status,
      coverage_status: coverageStatus,
      lifecycle,
      scenario_ids: links.map(record => record.scenario.scenario_id).sort(stableCompare),
      valid_scenario_ids: valid.map(record => record.scenario.scenario_id).sort(stableCompare),
      duplicate_scenario_ids: duplicates.map(record => record.scenario.scenario_id).sort(stableCompare),
      excluded_scenario_ids: excluded.map(record => record.scenario.scenario_id).sort(stableCompare),
    };
  });
  return {
    entries,
    covered_requirement_ids: entries.filter(entry => entry.coverage_status === 'covered' || entry.coverage_status === 'partial').map(entry => entry.requirement_id),
    partial_requirement_ids: entries.filter(entry => entry.coverage_status === 'partial' || entry.status === 'partial').map(entry => entry.requirement_id),
    uncovered_requirement_ids: entries.filter(entry => entry.coverage_status === 'uncovered').map(entry => entry.requirement_id),
    duplicate_requirement_ids: entries.filter(entry => entry.status === 'duplicate' || entry.duplicate_scenario_ids.length > 0).map(entry => entry.requirement_id),
    excluded_requirement_ids: entries.filter(entry => entry.status === 'excluded' || entry.excluded_scenario_ids.length > 0).map(entry => entry.requirement_id),
  };
}

function buildRegenerationRequests(
  diagnostics: Qa16Diagnostic[],
  coverage: Qa16CoverageMatrix,
  options: Qa16ValidationOptions,
): Qa16RegenerationRequest[] {
  const grouped = new Map<string, { reasons: Set<Qa16RegenerationReason>; requirementIds: Set<string>; scenarioIds: Set<string> }>();
  for (const diagnostic of diagnostics) {
    if (!diagnostic.scenario_id && !diagnostic.requirement_id) continue;
    const key = diagnostic.code;
    const group = grouped.get(key) ?? { reasons: new Set(), requirementIds: new Set(), scenarioIds: new Set() };
    group.reasons.add(diagnostic.code);
    if (diagnostic.scenario_id) group.scenarioIds.add(diagnostic.scenario_id);
    if (diagnostic.requirement_id) group.requirementIds.add(diagnostic.requirement_id);
    grouped.set(key, group);
  }
  for (const entry of coverage.entries) {
    if (entry.status === 'uncovered' || entry.status === 'partial' || entry.status === 'excluded' || entry.status === 'duplicate') {
      const code: Qa16RegenerationReason = entry.status === 'uncovered' ? 'uncovered_requirement' : entry.status === 'partial' ? 'partial_coverage' : entry.status === 'excluded' ? 'excluded_coverage' : 'duplicate_scenario';
      const key = code;
      const group = grouped.get(key) ?? { reasons: new Set(), requirementIds: new Set(), scenarioIds: new Set() };
      group.reasons.add(code);
      group.requirementIds.add(entry.requirement_id);
      for (const scenarioId of [...entry.excluded_scenario_ids, ...entry.duplicate_scenario_ids]) group.scenarioIds.add(scenarioId);
      grouped.set(key, group);
    }
  }
  const attempt = Math.max(0, options.regeneration_attempt ?? 0);
  const maxAttempts = Math.max(0, options.max_regeneration_attempts ?? QA16_DEFAULT_MAX_REGENERATION_ATTEMPTS);
  if (attempt >= maxAttempts) {
    if (grouped.size > 0) diagnostics.push(warningDiagnostic('regeneration', 'regeneration_budget_exhausted', `Regeneration budget exhausted after ${maxAttempts} attempts.`));
    return [];
  }
  const maxRequests = Math.max(0, options.max_regeneration_requests ?? QA16_DEFAULT_MAX_REGENERATION_REQUESTS);
  return [...grouped.entries()]
    .sort(([left], [right]) => stableCompare(left, right))
    .slice(0, maxRequests)
    .map(([reason, group]) => {
      const requirementIds = [...group.requirementIds].sort(stableCompare);
      const scenarioIds = [...group.scenarioIds].sort(stableCompare);
      const requestId = `qa16-regeneration-${createHash('sha256').update(`${reason}\u0000${requirementIds.join(',')}\u0000${scenarioIds.join(',')}`).digest('hex').slice(0, 16)}`;
      return {
        request_id: requestId,
        requirement_ids: requirementIds,
        scenario_ids: scenarioIds,
        reasons: [...group.reasons].sort(stableCompare),
        attempt: attempt + 1,
        max_attempts: maxAttempts,
      };
    });
}

function toCoverageReport(coverage: Qa16CoverageMatrix, totalRequirements: number): CoverageReport {
  const covered = [...coverage.covered_requirement_ids].sort(stableCompare);
  const uncovered = Array.from({ length: totalRequirements }, (_, index) => coverage.entries[index]?.requirement_id)
    .filter((id): id is string => id !== undefined && !covered.includes(id));
  return CoverageReportSchema.parse({
    total_requirements: totalRequirements,
    covered_requirement_ids: covered,
    uncovered_requirement_ids: uncovered,
    coverage_percent: totalRequirements === 0 ? 0 : Math.round(covered.length * 10_000 / totalRequirements) / 100,
  });
}

function scenarioLifecycle(record: ScenarioRecord, approved: boolean, outcome: Qa16ScenarioExecutionOutcome | undefined): Qa16Lifecycle {
  const effectiveOutcome = approved ? outcome : undefined;
  return {
    generated: true,
    approved,
    executed: effectiveOutcome !== undefined && effectiveOutcome.state !== 'not_run',
    passing: record.semantic_valid && isPassing(effectiveOutcome),
    execution_state: approved && effectiveOutcome && effectiveOutcome.state !== 'not_run' ? effectiveOutcome.state : 'NOT_RUN',
  };
}

function resolveExecutionState(records: readonly ScenarioRecord[], outcomes: Qa16ScenarioExecutionById | undefined, approved: ReadonlySet<string>): Qa16Lifecycle['execution_state'] {
  const states = records
    .filter(record => approved.has(record.scenario.scenario_id))
    .map(record => getExecutionOutcome(outcomes, record.scenario.scenario_id)?.state)
    .filter((state): state is Qa16ExecutionState => state !== undefined && state !== 'not_run');
  if (states.length === 0) return 'NOT_RUN';
  if (states.includes('failed')) return 'failed';
  if (states.includes('blocked')) return 'blocked';
  if (states.includes('cancelled')) return 'cancelled';
  return 'passed';
}

function isPassing(outcome: Qa16ScenarioExecutionOutcome | undefined): boolean {
  if (!outcome || outcome.state !== 'passed') return false;
  if (outcome.assertion_count !== undefined && outcome.passed_assertion_count !== undefined) return outcome.assertion_count === outcome.passed_assertion_count;
  return true;
}

function getExecutionOutcome(outcomes: Qa16ScenarioExecutionById | undefined, scenarioId: string): Qa16ScenarioExecutionOutcome | undefined {
  if (!outcomes) return undefined;
  if (outcomes instanceof Map) return outcomes.get(scenarioId);
  return (outcomes as Readonly<Record<string, Qa16ScenarioExecutionOutcome>>)[scenarioId];
}

function executionEntries(outcomes: Qa16ScenarioExecutionById | undefined): readonly [string, Qa16ScenarioExecutionOutcome][] {
  if (!outcomes) return [];
  return outcomes instanceof Map ? [...outcomes.entries()] : Object.entries(outcomes);
}

function getMetadata(metadata: Qa16ScenarioMetadataById | undefined, scenarioId: string): Qa16ScenarioMetadata | undefined {
  if (!metadata) return undefined;
  if (metadata instanceof Map) return metadata.get(scenarioId);
  return (metadata as Readonly<Record<string, Qa16ScenarioMetadata>>)[scenarioId];
}

function uniqueRequirements(requirements: readonly Requirement[], diagnostics: Qa16Diagnostic[]): Requirement[] {
  const seen = new Set<string>();
  const unique: Requirement[] = [];
  for (const requirement of requirements) {
    if (seen.has(requirement.requirement_id)) {
      diagnostics.push(errorDiagnostic('semantic', 'invalid_requirement', `Requirement ID ${requirement.requirement_id} is repeated.`, undefined, requirement.requirement_id));
      continue;
    }
    seen.add(requirement.requirement_id);
    unique.push(requirement);
  }
  return unique.sort((left, right) => stableCompare(left.requirement_id, right.requirement_id));
}

function mapStep(stepId: string, instruction: string, index: number, count: number): Qa16RenderedStep {
  const trimmed = instruction.trim();
  const explicit = /^(Given|When|Then|And|But)\b\s*(.*)$/iu.exec(trimmed);
  if (explicit) {
    const keyword = `${explicit[1]![0]!.toUpperCase()}${explicit[1]!.slice(1).toLowerCase()}` as Qa16StepKeyword;
    return { step_id: stepId, keyword, instruction: explicit[2]!.trim() };
  }
  const keyword: Qa16StepKeyword = count === 1 || index === count - 1 ? 'Then' : index === 0 ? 'Given' : index === 1 ? 'When' : 'And';
  return { step_id: stepId, keyword, instruction: trimmed };
}

function normalizeTag(tag: string): string {
  return tag.startsWith('@') ? tag : `@${tag}`;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('en-US');
}

function oneLine(value: string): string {
  return value.replace(/\r?\n/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function stableSignature(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function sameProject(left: QaProjectIdentity, right: QaProjectIdentity): boolean {
  return left.project_id === right.project_id && left.environment_id === right.environment_id;
}

function errorDiagnostic(kind: Qa16DiagnosticKind, code: Qa16DiagnosticCode, message: string, scenarioId?: string, requirementId?: string): Qa16Diagnostic {
  return { kind, code, severity: 'error', message, ...(scenarioId ? { scenario_id: scenarioId } : {}), ...(requirementId ? { requirement_id: requirementId } : {}) };
}

function warningDiagnostic(kind: Qa16DiagnosticKind, code: Qa16DiagnosticCode, message: string, scenarioId?: string, requirementId?: string): Qa16Diagnostic {
  return { kind, code, severity: 'warning', message, ...(scenarioId ? { scenario_id: scenarioId } : {}), ...(requirementId ? { requirement_id: requirementId } : {}) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uniqueCodes(codes: readonly Qa16DiagnosticCode[]): Qa16DiagnosticCode[] {
  return [...new Set(codes)];
}

function stableCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function union(parent: Map<string, string>, left: string, right: string): void {
  const leftRoot = find(parent, left);
  const rightRoot = find(parent, right);
  if (leftRoot === rightRoot) return;
  const root = stableCompare(leftRoot, rightRoot) <= 0 ? leftRoot : rightRoot;
  const child = root === leftRoot ? rightRoot : leftRoot;
  parent.set(child, root);
}

function find(parent: Map<string, string>, value: string): string {
  const current = parent.get(value) ?? value;
  if (current === value) return value;
  const root = find(parent, current);
  parent.set(value, root);
  return root;
}

function nearGroups(parent: Map<string, string>): Qa16DuplicateGroup[] {
  const groups = new Map<string, string[]>();
  for (const value of parent.keys()) {
    const root = find(parent, value);
    const group = groups.get(root) ?? [];
    group.push(value);
    groups.set(root, group);
  }
  return [...groups.values()]
    .filter(group => group.length > 1)
    .map(group => {
      const scenarioIds = group.sort(stableCompare);
      return { kind: 'near' as const, canonical_scenario_id: scenarioIds[0]!, scenario_ids: scenarioIds };
    })
    .sort((left, right) => stableCompare(left.canonical_scenario_id, right.canonical_scenario_id));
}
