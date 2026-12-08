import {
  ContextPackSchema,
  EvidenceChunkSchema,
  QaProjectIdentitySchema,
  RequirementSchema,
  QaRunRequestSchema,
  SourceRefSchema,
  type QaContextBudgetSummary,
  type ContextPack,
  type EvidenceChunk,
  type QaProjectIdentity,
  type QaRunRequest,
  type Requirement,
  type SourceRef,
} from './contracts/index.js';
import { z } from 'zod';

export type TokenMeasurementMode = 'exact' | 'estimate';

export interface TokenMeasurement {
  readonly tokens: number;
  readonly mode: TokenMeasurementMode;
}

/** The sole token measurement dependency used by the builder. */
export interface ContextPackTokenCounter {
  measure(input: string): TokenMeasurement;
}

export interface ContextPackBuilderLimits {
  readonly max_context_tokens: number;
  readonly reserved_output_tokens: number;
  readonly max_input_tokens_per_run: number;
}

/** Optional excerpts are QA-01 evidence chunks ranked by their upstream provider. */
export type ContextPackExcerpt = EvidenceChunk;

export interface McpResponseBudget {
  readonly max_response_bytes?: number;
}

export interface BuildContextPacksInput {
  readonly project: QaProjectIdentity;
  readonly instructions: string;
  readonly requirements: readonly Requirement[];
  /** Per-batch request fields included in the generator payload. */
  readonly generation_request?: QaRunRequest;
  /** QA-01 metadata forwarded alongside every batch. */
  readonly context_metadata?: Pick<ContextPack, 'retrieval' | 'warnings'>;
  readonly mandatory_evidence?: readonly EvidenceChunk[];
  readonly optional_excerpts?: readonly ContextPackExcerpt[];
  readonly source_refs?: readonly SourceRef[];
  readonly limits: ContextPackBuilderLimits;
  readonly token_counter: ContextPackTokenCounter;
  readonly created_at?: string;
  readonly mcp_response_budget?: McpResponseBudget;
}

export type BlockedMandatoryItemKind = 'requirement' | 'evidence';
export type BlockedMandatoryReason =
  | 'item_exceeds_pack_budget'
  | 'run_input_cap_exceeded'
  | 'no_requirement_anchor'
  | 'contract_limit_exceeded';

export interface BlockedMandatoryItem {
  readonly item_type: BlockedMandatoryItemKind;
  readonly item_id: string;
  readonly source_refs: readonly SourceRef[];
  readonly source_ids: readonly string[];
  readonly required_input_tokens: number;
  readonly available_input_tokens: number;
  readonly reason: BlockedMandatoryReason;
}

export type OptionalOmissionReason =
  | 'duplicate_content'
  | 'no_useful_prefix_fits'
  | 'run_input_cap_exceeded'
  | 'pack_budget_exceeded'
  | 'contract_limit_exceeded';

export interface OptionalOmission {
  readonly evidence_id: string;
  readonly source_refs: readonly SourceRef[];
  readonly reason: OptionalOmissionReason;
  readonly canonical_evidence_id?: string;
}

export interface PrefixTruncation {
  readonly evidence_id: string;
  readonly original_content_length: number;
  readonly included_content_length: number;
  readonly original_content_tokens: number;
  readonly included_content_tokens: number;
  readonly measurement_mode: TokenMeasurementMode;
  readonly reason: 'pack_budget_exceeded';
}

export interface MergedEvidenceReferences {
  canonical_evidence_id: string;
  merged_evidence_ids: readonly string[];
  source_refs: readonly SourceRef[];
}

export interface ContextPackBatchBudget {
  readonly batch_index: number;
  readonly generator_input_tokens: number;
  readonly reserved_output_tokens: number;
  readonly model_context_tokens: number;
  readonly input_measurement_mode: TokenMeasurementMode;
  readonly output_measurement_mode: 'configured_reserve';
  readonly total_reserved_context_tokens: number;
}

export interface ContextPackBatch {
  readonly batch_index: number;
  readonly context: ContextPack;
  readonly budget: ContextPackBatchBudget;
}

export interface ContextPackBudgetReport {
  readonly per_batch: readonly ContextPackBatchBudget[];
  readonly aggregate_generator_input_tokens: number;
  readonly max_input_tokens_per_run: number;
  readonly aggregate_input_measurement_mode: TokenMeasurementMode;
  readonly generator_output: {
    readonly reserved_output_tokens_per_batch: number;
    readonly measurement_mode: 'configured_reserve';
  };
  readonly mcp_response: {
    readonly max_response_bytes?: number;
    readonly measured_response_bytes?: number;
    readonly measured: false;
    readonly enforcement: 'transport_adapter';
  };
}

/**
 * QA-14 metadata deliberately wraps, rather than changes, the QA-01 ContextPack.
 * A transport adapter can project this result into bounded MCP result pages.
 */
export interface ContextPackBuildResult {
  readonly status: 'complete' | 'blocked';
  readonly generator_instructions: string;
  readonly context_refresh_id?: string;
  readonly batches: readonly ContextPackBatch[];
  readonly blocked_mandatory_items: readonly BlockedMandatoryItem[];
  readonly omitted_optional_items: readonly OptionalOmission[];
  readonly truncated_optional_items: readonly PrefixTruncation[];
  readonly merged_evidence_references: readonly MergedEvidenceReferences[];
  readonly budget: ContextPackBudgetReport;
}

export function summarizeContextPackBuild(build: ContextPackBuildResult, sampleLimit = 20): QaContextBudgetSummary {
  const samples = [
    ...build.omitted_optional_items.map(item => ({ item_id: item.evidence_id, action: 'omitted_optional' as const, reason: item.reason })),
    ...build.truncated_optional_items.map(item => ({ item_id: item.evidence_id, action: 'truncated_optional' as const, reason: item.reason })),
    ...build.blocked_mandatory_items.map(item => ({ item_id: item.item_id, action: 'blocked_mandatory' as const, reason: item.reason })),
  ];
  return {
    status: build.status,
    batch_count: build.batches.length,
    aggregate_input_tokens: build.budget.aggregate_generator_input_tokens,
    max_input_tokens_per_run: build.budget.max_input_tokens_per_run,
    input_measurement_mode: build.budget.aggregate_input_measurement_mode,
    reserved_output_tokens_per_batch: build.budget.generator_output.reserved_output_tokens_per_batch,
    omitted_optional_count: build.omitted_optional_items.length,
    truncated_optional_count: build.truncated_optional_items.length,
    blocked_mandatory_count: build.blocked_mandatory_items.length,
    samples: samples.slice(0, sampleLimit),
    samples_truncated: samples.length > sampleLimit,
  };
}

const TokenMeasurementModeSchema = z.enum(['exact', 'estimate']);
const ContextPackBatchBudgetSchema = z.object({
  batch_index: z.number().int().min(0).max(249),
  generator_input_tokens: z.number().int().min(0).max(1_000_000_000),
  reserved_output_tokens: z.number().int().min(0).max(1_000_000_000),
  model_context_tokens: z.number().int().min(1).max(1_000_000_000),
  input_measurement_mode: TokenMeasurementModeSchema,
  output_measurement_mode: z.literal('configured_reserve'),
  total_reserved_context_tokens: z.number().int().min(0).max(1_000_000_000),
}).strict();
const BlockedMandatoryItemSchema = z.object({
  item_type: z.enum(['requirement', 'evidence']),
  item_id: z.string().min(1).max(128),
  source_refs: SourceRefSchema.array().max(100),
  source_ids: z.array(z.string().min(1).max(128)).max(100),
  required_input_tokens: z.number().int().min(0).max(1_000_000_000),
  available_input_tokens: z.number().int().min(0).max(1_000_000_000),
  reason: z.enum(['item_exceeds_pack_budget', 'run_input_cap_exceeded', 'no_requirement_anchor', 'contract_limit_exceeded']),
}).strict();
const OptionalOmissionSchema = z.object({
  evidence_id: z.string().min(1).max(128),
  source_refs: SourceRefSchema.array().max(100),
  reason: z.enum(['duplicate_content', 'no_useful_prefix_fits', 'run_input_cap_exceeded', 'pack_budget_exceeded', 'contract_limit_exceeded']),
  canonical_evidence_id: z.string().min(1).max(128).optional(),
}).strict();
const PrefixTruncationSchema = z.object({
  evidence_id: z.string().min(1).max(128),
  original_content_length: z.number().int().min(0),
  included_content_length: z.number().int().min(0),
  original_content_tokens: z.number().int().min(0),
  included_content_tokens: z.number().int().min(0),
  measurement_mode: TokenMeasurementModeSchema,
  reason: z.literal('pack_budget_exceeded'),
}).strict();
const MergedEvidenceReferencesSchema = z.object({
  canonical_evidence_id: z.string().min(1).max(128),
  merged_evidence_ids: z.array(z.string().min(1).max(128)).min(1).max(500),
  source_refs: SourceRefSchema.array().max(100),
}).strict();

/** Durable internal envelope; QA-01 ContextPack remains unchanged. */
export const ContextPackBuildResultSchema = z.object({
  status: z.enum(['complete', 'blocked']),
  generator_instructions: z.string().max(20_000),
  context_refresh_id: z.string().uuid().optional(),
  batches: z.array(z.object({
    batch_index: z.number().int().min(0).max(249),
    context: ContextPackSchema,
    budget: ContextPackBatchBudgetSchema,
  }).strict()).max(250),
  blocked_mandatory_items: BlockedMandatoryItemSchema.array().max(1_000),
  omitted_optional_items: OptionalOmissionSchema.array().max(5_000),
  truncated_optional_items: PrefixTruncationSchema.array().max(5_000),
  merged_evidence_references: MergedEvidenceReferencesSchema.array().max(5_000),
  budget: z.object({
    per_batch: ContextPackBatchBudgetSchema.array().max(250),
    aggregate_generator_input_tokens: z.number().int().min(0).max(1_000_000_000),
    max_input_tokens_per_run: z.number().int().min(1).max(1_000_000_000),
    aggregate_input_measurement_mode: TokenMeasurementModeSchema,
    generator_output: z.object({
      reserved_output_tokens_per_batch: z.number().int().min(0).max(1_000_000_000),
      measurement_mode: z.literal('configured_reserve'),
    }).strict(),
    mcp_response: z.object({
      max_response_bytes: z.number().int().positive().optional(),
      measured_response_bytes: z.number().int().nonnegative().optional(),
      measured: z.literal(false),
      enforcement: z.literal('transport_adapter'),
    }).strict(),
  }).strict(),
}).strict();

export class ContextPackBuilderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextPackBuilderError';
  }
}

/** Conservative UTF-8 estimator used when a model-specific tokenizer is unavailable. */
export const conservativeContextPackTokenCounter: ContextPackTokenCounter = {
  measure(input) {
    return { tokens: Math.ceil(Buffer.byteLength(input, 'utf8') / 4), mode: 'estimate' };
  },
};

interface PackState {
  requirements: Requirement[];
  evidence: EvidenceChunk[];
  input_tokens: number;
  input_measurement_mode: TokenMeasurementMode;
}

interface CanonicalEvidence {
  evidence: EvidenceChunk;
  mandatory: boolean;
  source_refs: SourceRef[];
}

interface EvidenceCollection {
  mandatory: CanonicalEvidence[];
  optional: CanonicalEvidence[];
  duplicate_optional_omissions: OptionalOmission[];
  merged_references: MergedEvidenceReferences[];
}

interface PlacementResult {
  readonly pack_index: number;
  readonly state: PackState;
}

const EMPTY_MEASUREMENT_MODE: TokenMeasurementMode = 'exact';

/** Build one or more QA-01-valid context packs within the injected token budgets. */
export function buildContextPacks(input: BuildContextPacksInput): ContextPackBuildResult {
  const normalized = normalizeInput(input);
  const createdAt = normalized.created_at!;
  const evidence = canonicalizeEvidence(normalized.mandatory_evidence ?? [], normalized.optional_excerpts ?? []);
  const states: PackState[] = [];
  const blockedMandatoryItems: BlockedMandatoryItem[] = [];
  const truncatedOptionalItems: PrefixTruncation[] = [];
  const omittedOptionalItems: OptionalOmission[] = [...evidence.duplicate_optional_omissions];

  for (const requirement of normalized.requirements) {
    const currentIndex = states.length - 1;
    if (currentIndex >= 0) {
      const currentPlacement = placeItem(states, currentIndex, { requirements: [requirement], evidence: [] }, normalized, createdAt);
      if (currentPlacement) {
        states[currentIndex] = currentPlacement.state;
        continue;
      }
    }

    const freshPlacement = placeItem(states, undefined, { requirements: [requirement], evidence: [] }, normalized, createdAt);
    if (freshPlacement) {
      states.push(freshPlacement.state);
      continue;
    }

    blockedMandatoryItems.push(blockedItemForRequirement(requirement, normalized, states));
  }

  for (const candidate of evidence.mandatory) {
    const placement = placeEvidenceInExistingPacks(states, candidate.evidence, normalized, createdAt);
    if (placement) {
      states[placement.pack_index] = placement.state;
      continue;
    }

    blockedMandatoryItems.push(blockedItemForEvidence(candidate, normalized, states));
  }

  for (const candidate of evidence.optional) {
    const fullPlacement = placeEvidenceInExistingPacks(states, candidate.evidence, normalized, createdAt);
    if (fullPlacement) {
      states[fullPlacement.pack_index] = fullPlacement.state;
      continue;
    }

    const prefixPlacement = placeOptionalPrefix(states, candidate.evidence, normalized, createdAt);
    if (prefixPlacement) {
      states[prefixPlacement.pack_index] = prefixPlacement.state;
      truncatedOptionalItems.push(prefixPlacement.truncation);
      continue;
    }

    omittedOptionalItems.push({
      evidence_id: candidate.evidence.evidence_id,
      source_refs: candidate.source_refs,
      reason: omissionReason(states, candidate.evidence, normalized, createdAt),
    });
  }

  const batches = states.map((state, index) => createBatch(state, index, normalized, createdAt));
  const budgets = batches.map(batch => batch.budget);
  const aggregateInputTokens = budgets.reduce((total, budget) => total + budget.generator_input_tokens, 0);
  const aggregateMode = budgets.some(budget => budget.input_measurement_mode === 'estimate') ? 'estimate' : EMPTY_MEASUREMENT_MODE;

  return ContextPackBuildResultSchema.parse({
    status: blockedMandatoryItems.length > 0 ? 'blocked' : 'complete',
    generator_instructions: normalized.instructions,
    batches,
    blocked_mandatory_items: blockedMandatoryItems,
    omitted_optional_items: omittedOptionalItems,
    truncated_optional_items: truncatedOptionalItems,
    merged_evidence_references: evidence.merged_references,
    budget: {
      per_batch: budgets,
      aggregate_generator_input_tokens: aggregateInputTokens,
      max_input_tokens_per_run: normalized.limits.max_input_tokens_per_run,
      aggregate_input_measurement_mode: aggregateMode,
      generator_output: {
        reserved_output_tokens_per_batch: normalized.limits.reserved_output_tokens,
        measurement_mode: 'configured_reserve',
      },
      mcp_response: {
        ...((normalized.mcp_response_budget ?? {}).max_response_bytes === undefined
          ? {}
          : { max_response_bytes: (normalized.mcp_response_budget ?? {}).max_response_bytes }),
        measured: false,
        enforcement: 'transport_adapter',
      },
    },
  }) as ContextPackBuildResult;
}

function normalizeInput(input: BuildContextPacksInput): BuildContextPacksInput {
  if (!input || typeof input !== 'object') throw new ContextPackBuilderError('Context pack builder input is required.');
  if (typeof input.instructions !== 'string') throw new ContextPackBuilderError('Builder instructions must be a string.');
  if (!input.token_counter || typeof input.token_counter.measure !== 'function') throw new ContextPackBuilderError('A token counter must be injected.');

  const project = QaProjectIdentitySchema.safeParse(input.project);
  if (!project.success) throw new ContextPackBuilderError('Project identity is invalid.');
  const generationRequest = input.generation_request === undefined
    ? undefined
    : QaRunRequestSchema.safeParse(input.generation_request);
  if (generationRequest && !generationRequest.success) throw new ContextPackBuilderError('Generator request does not match QA-01.');
  if (generationRequest?.success && (generationRequest.data.project.project_id !== project.data.project_id
    || generationRequest.data.project.environment_id !== project.data.environment_id)) {
    throw new ContextPackBuilderError('Generator request and context pack belong to different projects or environments.');
  }
  const requirements = RequirementSchema.array().safeParse(input.requirements);
  if (!requirements.success || requirements.data.length === 0) throw new ContextPackBuilderError('At least one requirement is required.');
  if (new Set(requirements.data.map(requirement => requirement.requirement_id)).size !== requirements.data.length) {
    throw new ContextPackBuilderError('Requirement IDs must be unique.');
  }
  const mandatoryEvidence = EvidenceChunkSchema.array().safeParse(input.mandatory_evidence ?? []);
  if (!mandatoryEvidence.success) throw new ContextPackBuilderError('Mandatory evidence is invalid.');
  const optionalExcerpts = EvidenceChunkSchema.array().safeParse(input.optional_excerpts ?? []);
  if (!optionalExcerpts.success) throw new ContextPackBuilderError('Optional excerpts are invalid.');
  const allEvidenceIds = [...mandatoryEvidence.data, ...optionalExcerpts.data].map(evidence => evidence.evidence_id);
  if (new Set(allEvidenceIds).size !== allEvidenceIds.length) throw new ContextPackBuilderError('Evidence IDs must be unique.');
  const sourceRefs = SourceRefSchema.array().max(500).safeParse(input.source_refs ?? []);
  if (!sourceRefs.success) throw new ContextPackBuilderError('Source references are invalid.');
  validateLimits(input.limits);

  const mcpResponseBudget = input.mcp_response_budget ?? {};
  if (mcpResponseBudget.max_response_bytes !== undefined
    && (!Number.isInteger(mcpResponseBudget.max_response_bytes) || mcpResponseBudget.max_response_bytes < 1)) {
    throw new ContextPackBuilderError('MCP response byte limit must be a positive integer.');
  }

  return {
    ...input,
    project: project.data,
    ...(generationRequest?.success ? { generation_request: generationRequest.data } : {}),
    requirements: requirements.data,
    mandatory_evidence: mandatoryEvidence.data,
    optional_excerpts: optionalExcerpts.data,
    source_refs: sourceRefs.data,
    mcp_response_budget: mcpResponseBudget,
    created_at: input.created_at ?? new Date().toISOString(),
  };
}

function validateLimits(limits: ContextPackBuilderLimits): void {
  if (!limits || typeof limits !== 'object') throw new ContextPackBuilderError('Builder limits are required.');
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value < 0) throw new ContextPackBuilderError(`${name} must be a non-negative integer.`);
  }
  if (limits.max_context_tokens < 1) throw new ContextPackBuilderError('max_context_tokens must be positive.');
}

function canonicalizeEvidence(
  mandatoryEvidence: readonly EvidenceChunk[],
  optionalExcerpts: readonly EvidenceChunk[],
): EvidenceCollection {
  const byContent = new Map<string, CanonicalEvidence>();
  const mandatory: CanonicalEvidence[] = [];
  const optional: CanonicalEvidence[] = [];
  const duplicateOptionalOmissions: OptionalOmission[] = [];
  const mergedReferences: MergedEvidenceReferences[] = [];

  const add = (evidence: EvidenceChunk, isMandatory: boolean): CanonicalEvidence => {
    const key = contentKey(evidence.content);
    const existing = byContent.get(key);
    if (existing) {
      existing.evidence = mergeEvidence(existing.evidence, evidence, isMandatory);
      existing.mandatory = existing.mandatory || isMandatory;
      existing.source_refs = uniqueSourceRefs([...existing.source_refs, ...evidenceSourceRefs(evidence)]);
      const record = mergedReferences.find(item => item.canonical_evidence_id === existing.evidence.evidence_id);
      if (record) {
        record.merged_evidence_ids = uniqueStrings([...record.merged_evidence_ids, evidence.evidence_id]);
        record.source_refs = uniqueSourceRefs([...record.source_refs, ...evidenceSourceRefs(evidence)]);
      } else {
        mergedReferences.push({
          canonical_evidence_id: existing.evidence.evidence_id,
          merged_evidence_ids: [evidence.evidence_id],
          source_refs: existing.source_refs,
        });
      }
      return existing;
    }

    const canonical: CanonicalEvidence = {
      evidence: isMandatory ? {...evidence, mandatory: true} : evidence,
      mandatory: isMandatory,
      source_refs: evidenceSourceRefs(evidence),
    };
    byContent.set(key, canonical);
    (isMandatory ? mandatory : optional).push(canonical);
    return canonical;
  };

  for (const evidence of mandatoryEvidence) add(evidence, true);

  const rankedOptional = optionalExcerpts.map((evidence, index) => ({evidence, index})).sort((left, right) => {
    const scoreDifference = evidenceRank(right.evidence) - evidenceRank(left.evidence);
    return scoreDifference || left.index - right.index;
  });
  for (const item of rankedOptional) {
    const canonical = add(item.evidence, false);
    if (canonical.evidence.evidence_id !== item.evidence.evidence_id) {
      duplicateOptionalOmissions.push({
        evidence_id: item.evidence.evidence_id,
        source_refs: evidenceSourceRefs(item.evidence),
        reason: 'duplicate_content',
        canonical_evidence_id: canonical.evidence.evidence_id,
      });
    }
  }

  return {mandatory, optional: optional.filter(item => !item.mandatory), duplicate_optional_omissions: duplicateOptionalOmissions, merged_references: mergedReferences};
}

function placeItem(
  states: readonly PackState[],
  existingIndex: number | undefined,
  item: {requirements: readonly Requirement[]; evidence: readonly EvidenceChunk[]},
  input: BuildContextPacksInput,
  createdAt: string,
): PlacementResult | undefined {
  const state = existingIndex === undefined
    ? emptyState()
    : states[existingIndex];
  if (!state) return undefined;
  const candidate = stateWithItemsAndMeasurement(state, item.requirements, item.evidence, input, createdAt);
  return canUseState(candidate, states, existingIndex, input, createdAt)
    ? {pack_index: existingIndex ?? states.length, state: candidate}
    : undefined;
}

function placeEvidenceInExistingPacks(
  states: readonly PackState[],
  evidence: EvidenceChunk,
  input: BuildContextPacksInput,
  createdAt: string,
): PlacementResult | undefined {
  for (let index = 0; index < states.length; index += 1) {
    const state = states[index];
    if (!state) continue;
    const candidate = stateWithItemsAndMeasurement(state, [], [evidence], input, createdAt);
    if (canUseState(candidate, states, index, input, createdAt)) {
      return {pack_index: index, state: candidate};
    }
  }
  return undefined;
}

function placeOptionalPrefix(
  states: readonly PackState[],
  evidence: EvidenceChunk,
  input: BuildContextPacksInput,
  createdAt: string,
): {pack_index: number; state: PackState; truncation: PrefixTruncation} | undefined {
  const codePoints = Array.from(evidence.content);
  for (let index = 0; index < states.length; index += 1) {
    const state = states[index];
    if (!state) continue;
    let low = 0;
    let high = codePoints.length;
    while (low < high) {
      const midpoint = Math.ceil((low + high) / 2);
      const prefixEvidence = evidenceWithPrefix(evidence, codePoints.slice(0, midpoint).join(''));
      const candidate = stateWithItemsAndMeasurement(state, [], [prefixEvidence], input, createdAt);
      if (canUseState(candidate, states, index, input, createdAt)) low = midpoint;
      else high = midpoint - 1;
    }
    if (low === 0) continue;
    const content = codePoints.slice(0, low).join('');
    if (content.trim().length === 0) continue;
    const prefixEvidence = evidenceWithPrefix(evidence, content);
    const candidate = stateWithItemsAndMeasurement(state, [], [prefixEvidence], input, createdAt);
    if (!canUseState(candidate, states, index, input, createdAt)) continue;
    const originalMeasurement = measure(input.token_counter, evidence.content);
    const includedMeasurement = measure(input.token_counter, content);
    return {
      pack_index: index,
      state: candidate,
      truncation: {
        evidence_id: evidence.evidence_id,
        original_content_length: codePoints.length,
        included_content_length: low,
        original_content_tokens: originalMeasurement.tokens,
        included_content_tokens: includedMeasurement.tokens,
        measurement_mode: originalMeasurement.mode === 'estimate' || includedMeasurement.mode === 'estimate' ? 'estimate' : 'exact',
        reason: 'pack_budget_exceeded',
      },
    };
  }
  return undefined;
}

function canUseState(
  candidate: PackState,
  states: readonly PackState[],
  replacedIndex: number | undefined,
  input: BuildContextPacksInput,
  createdAt: string,
): boolean {
  if (candidate.input_tokens + input.limits.reserved_output_tokens > input.limits.max_context_tokens) return false;
  const aggregate = states.reduce((total, state, index) => total + (index === replacedIndex ? candidate.input_tokens : state.input_tokens), 0)
    + (replacedIndex === undefined ? candidate.input_tokens : 0);
  if (aggregate > input.limits.max_input_tokens_per_run) return false;
  return buildPack(candidate, input, createdAt) !== undefined;
}

function stateWithItems(state: PackState, requirements: readonly Requirement[], evidence: readonly EvidenceChunk[]): PackState {
  return {
    requirements: [...state.requirements, ...requirements],
    evidence: [...state.evidence, ...evidence],
    input_tokens: state.input_tokens,
    input_measurement_mode: state.input_measurement_mode,
  };
}

function createBatch(state: PackState, index: number, input: BuildContextPacksInput, createdAt: string): ContextPackBatch {
  const context = buildPack(state, input, createdAt);
  if (!context) throw new ContextPackBuilderError('Builder produced an invalid QA-01 context pack.');
  return {
    batch_index: index + 1,
    context,
    budget: {
      batch_index: index + 1,
      generator_input_tokens: state.input_tokens,
      reserved_output_tokens: input.limits.reserved_output_tokens,
      model_context_tokens: input.limits.max_context_tokens,
      input_measurement_mode: state.input_measurement_mode,
      output_measurement_mode: 'configured_reserve',
      total_reserved_context_tokens: state.input_tokens + input.limits.reserved_output_tokens,
    },
  };
}

function buildPack(state: PackState, input: BuildContextPacksInput, createdAt: string): ContextPack | undefined {
  if (state.requirements.length === 0) return undefined;
  const sourceRefs = uniqueSourceRefs([
    ...(input.source_refs ?? []),
    ...state.requirements.flatMap(requirement => requirement.source_refs),
    ...state.evidence.flatMap(evidence => evidenceSourceRefs(evidence)),
  ]);
  const context = {
    project: input.project,
    created_at: createdAt,
    requirements: state.requirements,
    evidence: state.evidence,
    source_refs: sourceRefs,
    confidence: state.evidence.length ? Math.min(...state.evidence.map(evidence => evidence.confidence)) : 1,
    provenance: {
      method: 'derived' as const,
      recorded_at: createdAt,
      source_refs: sourceRefs.slice(0, 100),
    },
    ...(input.context_metadata?.retrieval ? { retrieval: input.context_metadata.retrieval } : {}),
    ...(input.context_metadata?.warnings?.length ? { warnings: input.context_metadata.warnings } : {}),
  };
  const parsed = ContextPackSchema.safeParse(context);
  return parsed.success ? parsed.data : undefined;
}

function renderState(input: BuildContextPacksInput, state: PackState, createdAt: string): string {
  const context = buildPack(state, input, createdAt);
  if (!context) return '';
  const request = input.generation_request
    ? {
      ...input.generation_request,
      requirement_ids: state.requirements.map(requirement => requirement.requirement_id),
      limits: {
        max_scenarios: input.generation_request.limits?.max_scenarios ?? 100,
        max_evidence_chunks: Math.min(input.generation_request.limits?.max_evidence_chunks ?? 500, context.evidence.length),
      },
    }
    : undefined;
  return JSON.stringify({
    contract_version: 1,
    ...(request ? { request } : {}),
    context,
    ...(input.instructions ? { instructions: input.instructions } : {}),
  });
}

function emptyState(): PackState {
  return {requirements: [], evidence: [], input_tokens: 0, input_measurement_mode: EMPTY_MEASUREMENT_MODE};
}

function measureState(input: BuildContextPacksInput, state: PackState, createdAt = input.created_at ?? new Date().toISOString()): PackState {
  const measurement = measure(input.token_counter, renderState(input, state, createdAt));
  return {...state, input_tokens: measurement.tokens, input_measurement_mode: measurement.mode};
}

function measure(tokenCounter: ContextPackTokenCounter, value: string): TokenMeasurement {
  const measurement = tokenCounter.measure(value);
  if (!measurement || !Number.isInteger(measurement.tokens) || measurement.tokens < 0) {
    throw new ContextPackBuilderError('Token counter returned an invalid token count.');
  }
  if (measurement.mode !== 'exact' && measurement.mode !== 'estimate') {
    throw new ContextPackBuilderError('Token counter returned an invalid measurement mode.');
  }
  return measurement;
}

function stateWithItemsAndMeasurement(
  state: PackState,
  requirements: readonly Requirement[],
  evidence: readonly EvidenceChunk[],
  input: BuildContextPacksInput,
  createdAt: string,
): PackState {
  return measureState(input, stateWithItems(state, requirements, evidence), createdAt);
}

function blockedItemForRequirement(requirement: Requirement, input: BuildContextPacksInput, states: readonly PackState[]): BlockedMandatoryItem {
  const probe = measureState(input, stateWithItems(emptyState(), [requirement], []));
  return {
    item_type: 'requirement',
    item_id: requirement.requirement_id,
    source_refs: requirement.source_refs,
    source_ids: requirement.source_refs.map(sourceRef => sourceRef.source_id),
    required_input_tokens: probe.input_tokens,
    available_input_tokens: availableInputTokens(input, states),
    reason: probe.input_tokens + input.limits.reserved_output_tokens > input.limits.max_context_tokens
      ? 'item_exceeds_pack_budget'
      : 'run_input_cap_exceeded',
  };
}

function blockedItemForEvidence(candidate: CanonicalEvidence, input: BuildContextPacksInput, states: readonly PackState[]): BlockedMandatoryItem {
  const probe = measureState(input, stateWithItems(emptyState(), [], [candidate.evidence]));
  const noAnchor = states.length === 0;
  const fitsContext = states.some(state => {
    const candidateState = stateWithItemsAndMeasurement(state, [], [candidate.evidence], input, input.created_at ?? new Date().toISOString());
    return candidateState.input_tokens + input.limits.reserved_output_tokens <= input.limits.max_context_tokens;
  });
  return {
    item_type: 'evidence',
    item_id: candidate.evidence.evidence_id,
    source_refs: candidate.source_refs,
    source_ids: candidate.source_refs.map(sourceRef => sourceRef.source_id),
    required_input_tokens: probe.input_tokens,
    available_input_tokens: availableInputTokens(input, states),
    reason: noAnchor
      ? 'no_requirement_anchor'
      : !fitsContext
        ? 'item_exceeds_pack_budget'
        : 'run_input_cap_exceeded',
  };
}

function availableInputTokens(input: BuildContextPacksInput, states: readonly PackState[]): number {
  const aggregate = states.reduce((total, state) => total + state.input_tokens, 0);
  return Math.max(0, Math.min(input.limits.max_context_tokens - input.limits.reserved_output_tokens, input.limits.max_input_tokens_per_run - aggregate));
}

function omissionReason(states: readonly PackState[], evidence: EvidenceChunk, input: BuildContextPacksInput, createdAt: string): OptionalOmissionReason {
  const contractCandidate = states.some(state => buildPack(stateWithItems(state, [], [evidence]), input, createdAt) === undefined);
  if (contractCandidate && states.every(state => buildPack(stateWithItems(state, [], [evidence]), input, createdAt) === undefined)) return 'contract_limit_exceeded';
  const fullMeasurement = measureState(input, stateWithItems(emptyState(), [], [evidence]));
  if (fullMeasurement.input_tokens + input.limits.reserved_output_tokens > input.limits.max_context_tokens) return 'pack_budget_exceeded';
  return 'run_input_cap_exceeded';
}

function evidenceWithPrefix(evidence: EvidenceChunk, content: string): EvidenceChunk {
  return {
    ...evidence,
    content,
    selection_reasons: uniqueStrings([...(evidence.selection_reasons ?? []), 'deterministic_prefix_truncation']).slice(0, 10),
  };
}

function mergeEvidence(left: EvidenceChunk, right: EvidenceChunk, rightMandatory: boolean): EvidenceChunk {
  const reasons = uniqueStrings([...(left.selection_reasons ?? []), ...(right.selection_reasons ?? [])]);
  return {
    ...left,
    mandatory: Boolean(left.mandatory || right.mandatory || rightMandatory),
    confidence: Math.min(left.confidence, right.confidence),
    provenance: {
      ...left.provenance,
      source_refs: uniqueSourceRefs([...evidenceSourceRefs(left), ...evidenceSourceRefs(right)]).slice(0, 100),
    },
    ranking_score: Math.max(left.ranking_score ?? Number.NEGATIVE_INFINITY, right.ranking_score ?? Number.NEGATIVE_INFINITY) === Number.NEGATIVE_INFINITY
      ? undefined
      : Math.max(left.ranking_score ?? Number.NEGATIVE_INFINITY, right.ranking_score ?? Number.NEGATIVE_INFINITY),
    score: left.score === undefined && right.score === undefined
      ? undefined
      : Math.max(left.score ?? 0, right.score ?? 0),
    selection_reasons: reasons.length ? reasons.slice(0, 10) : undefined,
  };
}

function evidenceRank(evidence: EvidenceChunk): number {
  return evidence.ranking_score ?? evidence.score ?? 0;
}

function contentKey(content: string): string {
  return content.replace(/\r\n?/g, '\n').trim();
}

function evidenceSourceRefs(evidence: EvidenceChunk): SourceRef[] {
  return uniqueSourceRefs([evidence.source_ref, ...evidence.provenance.source_refs]);
}

function uniqueSourceRefs(sourceRefs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  const result: SourceRef[] = [];
  for (const sourceRef of sourceRefs) {
    const key = JSON.stringify(sourceRef);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(sourceRef);
  }
  return result;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}
